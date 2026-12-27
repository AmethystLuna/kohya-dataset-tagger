"""Model-based box detection for the crop panel (p0-spec §4.17): faces, heads and bodies.

What this is
------------
One image in, up to three lists of boxes out (face / head / body), in the image's **display
coordinates** - the same frame the crop dialog draws and the same frame /api/crop/apply expects.
It is a *suggestion* engine, not a writer: nothing here touches the filesystem, and a caller that
ignores the boxes loses nothing.

Why this lives in autotag/
--------------------------
This package already owns the two things detection needs and nothing else does: model discovery
through the search roots (config.model_search_roots) and the local-model inventory the tagger
reads. A second discovery path in core/ would be a second answer to "where is a model?", and that
is the one question this repository has already settled once. The dependency direction is
unchanged: api -> autotag, and autotag imports no core module.

The catalog is **data, not weights**
------------------------------------
CATALOG lists what may be installed - id, capability, domain, file, size, licence, upstream URL,
evidence level - and never ships a model file. A model counts as installed when the file is where
one of the two layouts below puts it:

    <search root>/<spec.id>/model.onnx                      # flat: what the user downloads by hand
    <search root>/models--<org>--<name>/snapshots/*/<file>  # the HuggingFace cache layout

Everything else (reported as "missing") is the caller's cue to show an install hint. The weights
are the user's download; this repository only carries the list.

Two model families
------------------
yolo  - YOLOv8-style export, output (1, N, 4+classes) or (1, 4+classes, N), raw pixels of a
        letterboxed RGB image scaled to 0..1. class_index selects the scored column (0 for a
        single-class model; 0 = person for COCO).
yunet - OpenCV Zoo YuNet 2023mar, fixed 640x640 RGB 0..255, anchor-free outputs per stride
        (cls_<s> / obj_<s> / bbox_<s>). Kept because it is the light, permissively licensed face
        detector for **photographs**; it does not work on illustrations.

Coordinates, once, at the boundary
----------------------------------
The caller passes the already exif_transpose-ed work image (possibly downscaled by draft) plus the
**display size** it stands for. Boxes are decoded in the letterboxed model frame, divided by the
letterbox scale, then multiplied by display/work - so a box is always a rectangle of the image as
the user sees it, never of a downscaled buffer. Getting this wrong is invisible in the response and
wrong on disk, which is why it happens in exactly one function (detect).
"""
from __future__ import annotations

import hashlib
import math
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence

import numpy as np
from PIL import Image

__all__ = [
    "CAPABILITIES",
    "CATALOG",
    "DEFAULT_SIZE",
    "DetectorDownloadCancelled",
    "DetectorDownloadError",
    "DetectorSpec",
    "Box",
    "by_id",
    "describe",
    "destination",
    "detect",
    "download_model",
    "find",
    "installed",
]

#: The box kinds the composition engine consumes. Order fixes the response key order.
CAPABILITIES: tuple[str, ...] = ("face", "head", "body")

#: Detection input long side when the caller does not derive one from the training resolution.
DEFAULT_SIZE = 1024
#: The derived long side IS the training resolution's long side (a 2048 target detects at 2048,
#: not at some other number). These bounds only keep a nonsense value from reaching ONNX.
MIN_SIZE = 64
MAX_SIZE = 4096
#: IoU used to fold duplicate detections (raw YOLO output is pre-NMS).
NMS_IOU = 0.5


@dataclass(frozen=True)
class Box:
    """One detection rectangle in display coordinates, with the model's own confidence."""

    x: int
    y: int
    width: int
    height: int
    score: float

    def as_dict(self) -> dict[str, Any]:
        return {"x": self.x, "y": self.y, "width": self.width, "height": self.height, "score": round(self.score, 4)}


@dataclass(frozen=True)
class DetectorSpec:
    """One catalog entry. file is the in-repo path of the weights, not a local path."""

    id: str
    title: str
    domain: str
    capability: str
    family: str
    input_size: int
    threshold: float
    repo: str
    file: str
    size_bytes: int
    license: str
    evidence: str
    class_index: int = 0
    #: SHA-256 of the weights file ("" = not pinned yet); checked after a download.
    sha256: str = ""

    @property
    def url(self) -> str:
        return "https://huggingface.co/%s/resolve/main/%s" % (self.repo, self.file)

    def as_dict(self, path: Path | None = None) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "domain": self.domain,
            "capability": self.capability,
            "family": self.family,
            "input_size": self.input_size,
            "threshold": self.threshold,
            "repo": self.repo,
            "file": self.file,
            "size_bytes": self.size_bytes,
            "license": self.license,
            "evidence": self.evidence,
            "sha256": self.sha256,
            "url": self.url,
            "installed": path is not None,
            "path": str(path) if path is not None else None,
        }


#: Every model this tool knows how to run. **No weights are shipped** - the list is the contract.
#: evidence says how the accuracy claim was reached: measured (this repository ran it) or
#: community (the upstream card's numbers are trusted; not re-measured here).
CATALOG: tuple[DetectorSpec, ...] = (
    DetectorSpec(
        id="anime-face-v1.4-n",
        title="Anime face",
        domain="anime",
        capability="face",
        family="yolo",
        input_size=1024,
        threshold=0.278,
        repo="deepghs/anime_face_detection",
        file="face_detect_v1.4_n/model.onnx",
        size_bytes=12102558,
        license="MIT (weights) / YOLOv8 export, AGPL lineage",
        evidence="measured",
        sha256="fd860b650a4377046842c3cd80d01b0b408bdfbdb4acee5759630f82c6ef04a9",
    ),
    DetectorSpec(
        id="anime-head-v2.0-n",
        title="Anime head",
        domain="anime",
        capability="head",
        family="yolo",
        input_size=1024,
        threshold=0.368,
        repo="deepghs/anime_head_detection",
        file="head_detect_v2.0_n/model.onnx",
        size_bytes=12104715,
        license="MIT (weights) / YOLOv8 export, AGPL lineage",
        evidence="measured",
        sha256="69b069d15c9b97e0d7e6db33ac1c3fd480b1be67b078922c29beacfac81ad9ac",
    ),
    DetectorSpec(
        id="anime-body-v1.1-n",
        title="Anime person",
        domain="anime",
        capability="body",
        family="yolo",
        input_size=1024,
        threshold=0.327,
        repo="deepghs/anime_person_detection",
        file="person_detect_v1.1_n/model.onnx",
        size_bytes=12102560,
        license="MIT (weights) / YOLOv8 export, AGPL lineage",
        evidence="measured",
        sha256="6fcdfc6af18b3a26aca62aad0e00faffbeea23413abf868808d2d98d399999c9",
    ),
    DetectorSpec(
        id="photo-face-yunet-2023mar",
        title="Photo face (YuNet)",
        domain="photo",
        capability="face",
        family="yunet",
        input_size=640,
        threshold=0.6,
        repo="opencv/opencv_zoo",
        file="models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        size_bytes=232589,
        license="MIT (OpenCV Zoo model directory)",
        evidence="community",
        sha256="8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    ),
)


# ---------------------------------------------------------------------------
# Discovery
# ---------------------------------------------------------------------------


def _roots() -> tuple[Path, ...]:
    from .. import config

    return tuple(config.current().model_search_roots)


def _candidate_paths(spec: DetectorSpec, roots: Sequence[Path]) -> Iterable[Path]:
    """The two layouts, in order: the flat drop-in first (cheapest to check, easiest to explain)."""
    for root in roots:
        yield root / spec.id / "model.onnx"
    org, _, name = spec.repo.partition("/")
    if not org or not name:
        return
    prefix = "models--%s--%s" % (org, name)
    in_repo = Path(spec.file)
    for root in roots:
        snapshots = root / prefix / "snapshots"
        try:
            entries = sorted(snapshots.glob("*"), reverse=True)
        except OSError:
            continue
        for snapshot in entries:
            yield snapshot / in_repo


def find(spec: DetectorSpec) -> Path | None:
    """The installed file for one spec, or None. No cache: a model dropped in appears at once."""
    for path in _candidate_paths(spec, _roots()):
        try:
            if path.is_file():
                return path
        except OSError:
            continue
    return None


def installed() -> dict[str, DetectorSpec]:
    """capability -> the first installed spec in catalog order (the catalog's order is the preference)."""
    chosen: dict[str, DetectorSpec] = {}
    for spec in CATALOG:
        if spec.capability in chosen:
            continue
        if find(spec) is not None:
            chosen[spec.capability] = spec
    return chosen


def describe() -> list[dict[str, Any]]:
    """The catalog plus what is installed here - the payload of GET /api/crop/detectors."""
    return [spec.as_dict(find(spec)) for spec in CATALOG]


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------

_SESSIONS: dict[tuple[str, float], Any] = {}
_LOCK = threading.Lock()


def _providers(ort: Any) -> list[str]:
    available = set(ort.get_available_providers())
    order = ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider")
    usable = [name for name in order if name in available]
    return usable or ["CPUExecutionProvider"]


def _session(path: Path) -> Any:
    """One InferenceSession per (file, mtime). mtime is in the key so replacing weights is seen."""
    key = (str(path), float(path.stat().st_mtime))
    with _LOCK:
        cached = _SESSIONS.get(key)
    if cached is not None:
        return cached
    import onnxruntime as ort  # noqa: PLC0415 - keeps the import out of the API import path

    session = ort.InferenceSession(str(path), providers=_providers(ort))
    with _LOCK:
        _SESSIONS[key] = session
    return session


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------


def _letterbox(rgb: np.ndarray, size: int) -> tuple[np.ndarray, float]:
    """Fit the image into size x size, top-left anchored, grey padding; returns (canvas, scale)."""
    height, width = rgb.shape[:2]
    scale = min(size / float(width), size / float(height))
    new_w = max(1, int(round(width * scale)))
    new_h = max(1, int(round(height * scale)))
    canvas = np.full((size, size, 3), 114, np.uint8)
    if (new_w, new_h) != (width, height):
        resized = np.asarray(Image.fromarray(rgb).resize((new_w, new_h), Image.Resampling.BILINEAR))
    else:
        resized = rgb
    canvas[:new_h, :new_w] = resized[:new_h, :new_w, :3]
    return canvas, scale or 1.0


def _nms(boxes: np.ndarray, scores: np.ndarray, iou: float = NMS_IOU) -> list[int]:
    """Greedy non-maximum suppression; YOLO exports are raw and YuNet overlaps across strides."""
    if len(boxes) == 0:
        return []
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = scores.argsort()[::-1]
    keep: list[int] = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        rest = order[1:]
        xx1 = np.maximum(x1[i], x1[rest])
        yy1 = np.maximum(y1[i], y1[rest])
        xx2 = np.minimum(x2[i], x2[rest])
        yy2 = np.minimum(y2[i], y2[rest])
        overlap = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        iou_value = overlap / (areas[i] + areas[rest] - overlap + 1e-9)
        order = rest[iou_value <= iou]
    return keep


def _decode_yolo(output: np.ndarray, threshold: float, class_index: int = 0) -> tuple[np.ndarray, np.ndarray]:
    """YOLOv8 output -> (boxes[:, 4] as x1,y1,x2,y2, scores). Unbatched, in letterbox pixels."""
    pred = np.asarray(output)
    if pred.ndim == 3:
        pred = pred[0]
    if pred.ndim != 2:
        raise ValueError("unexpected detection output shape %r" % (np.asarray(output).shape,))
    # Orientation: prefer the reading with more rows (anchors) among the ones that have at least
    # five columns - a real export has thousands of anchors, so this is unambiguous in practice.
    as_is = pred if pred.shape[1] >= 5 else None
    flipped = pred.T if pred.shape[0] >= 5 else None
    if as_is is not None and flipped is not None:
        pred = as_is if as_is.shape[0] >= flipped.shape[0] else flipped
    elif flipped is not None:
        pred = flipped
    if pred.shape[1] < 5:
        raise ValueError("detection output has %d columns; expected at least 5" % pred.shape[1])
    column = 4 + int(class_index)
    if column >= pred.shape[1]:
        raise ValueError("detection output has no class column %d" % column)
    scores = pred[:, column]
    keep = scores > float(threshold)
    if not np.any(keep):
        return np.zeros((0, 4), np.float32), np.zeros(0, np.float32)
    rows = pred[keep]
    scores = scores[keep]
    cx, cy, bw, bh = rows[:, 0], rows[:, 1], rows[:, 2], rows[:, 3]
    boxes = np.stack([cx - bw / 2.0, cy - bh / 2.0, cx + bw / 2.0, cy + bh / 2.0], axis=1)
    return boxes.astype(np.float32), scores.astype(np.float32)


def _decode_yunet(outputs: dict[str, np.ndarray], size: int, threshold: float) -> tuple[np.ndarray, np.ndarray]:
    """YuNet 2023mar -> boxes in letterbox pixels. Anchor-free: (col + offset) * stride, exp(w)."""
    boxes: list[list[float]] = []
    scores: list[float] = []
    for stride in (8, 16, 32):
        cls = outputs.get("cls_%d" % stride)
        obj = outputs.get("obj_%d" % stride)
        bbox = outputs.get("bbox_%d" % stride)
        if cls is None or obj is None or bbox is None:
            continue
        cls = np.asarray(cls)[0]
        obj = np.asarray(obj)[0]
        bbox = np.asarray(bbox)[0]
        score = np.sqrt(np.clip(cls[:, 0], 0.0, None) * np.clip(obj[:, 0], 0.0, None))
        feature = max(1, size // stride)
        for index in np.where(score > threshold)[0]:
            row, col = divmod(int(index), feature)
            cx = (col + bbox[index, 0]) * stride
            cy = (row + bbox[index, 1]) * stride
            width = math.exp(float(np.clip(bbox[index, 2], -20.0, 20.0))) * stride
            height = math.exp(float(np.clip(bbox[index, 3], -20.0, 20.0))) * stride
            boxes.append([cx - width / 2.0, cy - height / 2.0, cx + width / 2.0, cy + height / 2.0])
            scores.append(float(score[index]))
    if not boxes:
        return np.zeros((0, 4), np.float32), np.zeros(0, np.float32)
    return np.asarray(boxes, np.float32), np.asarray(scores, np.float32)


def _run(spec: DetectorSpec, session: Any, canvas: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """One session run, returning letterbox-pixel boxes. The two families differ in preprocessing."""
    input_name = session.get_inputs()[0].name
    if spec.family == "yunet":
        blob = canvas.astype(np.float32).transpose(2, 0, 1)[None]
        outputs = dict(zip([item.name for item in session.get_outputs()], session.run(None, {input_name: blob})))
        return _decode_yunet(outputs, spec.input_size, spec.threshold)
    blob = (canvas.astype(np.float32) / 255.0).transpose(2, 0, 1)[None]
    pred = session.run(None, {input_name: blob})[0]
    return _decode_yolo(pred, spec.threshold, spec.class_index)


def _to_display(
    boxes: np.ndarray,
    scores: np.ndarray,
    letterbox_scale: float,
    work_size: tuple[int, int],
    frame: tuple[int, int],
) -> list[Box]:
    """Letterbox pixels -> display coordinates, clamped to the frame."""
    if len(boxes) == 0:
        return []
    keep = _nms(boxes, scores)
    factor_x = float(frame[0]) / float(max(1, work_size[0]))
    factor_y = float(frame[1]) / float(max(1, work_size[1]))
    out: list[Box] = []
    for index in keep:
        x1, y1, x2, y2 = boxes[index] / letterbox_scale
        x1 *= factor_x
        x2 *= factor_x
        y1 *= factor_y
        y2 *= factor_y
        left = int(round(max(0.0, min(x1, float(frame[0])))))
        top = int(round(max(0.0, min(y1, float(frame[1])))))
        right = int(round(max(0.0, min(x2, float(frame[0])))))
        bottom = int(round(max(0.0, min(y2, float(frame[1])))))
        width = max(1, right - left)
        height = max(1, bottom - top)
        out.append(Box(x=left, y=top, width=width, height=height, score=float(scores[index])))
    return out


# ---------------------------------------------------------------------------
# The one public call
# ---------------------------------------------------------------------------


def detect(
    image: Image.Image,
    kinds: Sequence[str] = CAPABILITIES,
    *,
    frame: tuple[int, int] | None = None,
    size: int = DEFAULT_SIZE,
) -> dict[str, Any]:
    """Detect the requested box kinds in one display-oriented work image.

    image is already EXIF-transposed (and may be a draft()-downscaled decode); frame is the display
    size it stands for, defaulting to image.size. The returned boxes are in frame coordinates. A
    capability whose model is not installed is reported in missing with an empty list - an absent
    model is a normal state, not an error.
    """
    frame = (int(frame[0]), int(frame[1])) if frame else (int(image.size[0]), int(image.size[1]))
    long_side = int(max(1, size))
    long_side = max(MIN_SIZE, min(MAX_SIZE, long_side))
    started = time.perf_counter()
    rgb = np.asarray(image.convert("RGB"))
    canvas, letterbox_scale = _letterbox(rgb, long_side)
    chosen = installed()
    boxes_out: dict[str, list[dict[str, Any]]] = {}
    models_out: dict[str, str | None] = {}
    missing: list[str] = []
    for kind in kinds:
        spec = chosen.get(kind)
        if spec is None:
            missing.append(kind)
            boxes_out[kind] = []
            models_out[kind] = None
            continue
        path = find(spec)
        if path is None:
            missing.append(kind)
            boxes_out[kind] = []
            models_out[kind] = None
            continue
        raw_boxes, raw_scores = _run(spec, _session(path), canvas)
        boxes_out[kind] = [box.as_dict() for box in _to_display(raw_boxes, raw_scores, letterbox_scale, image.size, frame)]
        models_out[kind] = spec.id
    return {
        "boxes": boxes_out,
        "models": models_out,
        "missing": missing,
        "size": long_side,
        "elapsed_ms": int(round((time.perf_counter() - started) * 1000)),
    }


# ---------------------------------------------------------------------------
# Download (the same policy as the tagger: user-clicked, job-shaped, verified)
# ---------------------------------------------------------------------------

_CHUNK = 1 << 20
_USER_AGENT = "kohya-dataset-tagger"


class DetectorDownloadError(RuntimeError):
    """A detector model could not be downloaded (every endpoint failed, or the bytes were wrong)."""


class DetectorDownloadCancelled(DetectorDownloadError):
    """The user cancelled; like the tagger's download, this never falls back to another endpoint."""


def by_id(spec_id: str) -> DetectorSpec | None:
    for spec in CATALOG:
        if spec.id == spec_id:
            return spec
    return None


def destination(spec: DetectorSpec, dest_root: Path | str) -> Path:
    """Where a downloaded detector lands: the flat layout the discovery already reads."""
    return Path(dest_root) / spec.id / "model.onnx"


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _stream_to(url: str, part: Path, expected: int, progress: Any, cancel: Any) -> None:
    """Stream one URL to part, reporting bytes. Split out so a test can drive download_model offline."""
    import httpx

    timeout = httpx.Timeout(120.0, connect=15.0)
    with httpx.Client(
        timeout=timeout,
        follow_redirects=True,
        headers={"User-Agent": _USER_AGENT},
    ) as client:
        with client.stream("GET", url) as response:
            response.raise_for_status()
            declared = int(response.headers.get("content-length") or 0)
            total = declared if declared > 0 else int(expected)
            done = 0
            with open(part, "wb") as handle:
                for chunk in response.iter_bytes(_CHUNK):
                    if cancel is not None and cancel():
                        raise DetectorDownloadCancelled("download of %s was cancelled" % url)
                    handle.write(chunk)
                    done += len(chunk)
                    if progress is not None:
                        progress(done, total)


def download_model(
    spec_id: str,
    dest_root: Path | str,
    *,
    progress: Any = None,
    cancel: Any = None,
) -> Path:
    """Download one detector model into dest_root/<id>/model.onnx (the flat layout).

    Mirrors the tagger's download rules: the endpoint order comes from download.endpoints() (so
    KOHYA_TAGGER_HF_ENDPOINT and the hf-mirror fallback work identically), the bytes go to a .part
    file that is replaced atomically only after the size and the sha256 check, a failure leaves no
    half file behind, and an already-present file of the right size is a no-op. A cancel never
    falls back to another endpoint.
    """
    from . import download as download_module

    spec = by_id(spec_id)
    if spec is None:
        raise KeyError("unknown detector id: %r" % (spec_id,))
    dest = destination(spec, dest_root)
    try:
        if dest.is_file() and dest.stat().st_size == spec.size_bytes:
            return dest
    except OSError:
        pass
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    failures: list[str] = []
    for endpoint in download_module.endpoints():
        if cancel is not None and cancel():
            raise DetectorDownloadCancelled("download of %s was cancelled (before switching endpoints)" % spec_id)
        url = download_module.resolve_url(endpoint, spec.repo, spec.file)
        try:
            _stream_to(url, part, spec.size_bytes, progress, cancel)
            actual = part.stat().st_size
            if actual != spec.size_bytes:
                raise DetectorDownloadError(
                    "byte count mismatch: %s expected %d bytes, got %d (%s)" % (spec.file, spec.size_bytes, actual, url)
                )
            if spec.sha256:
                digest = hashlib.sha256(part.read_bytes()).hexdigest()
                if digest != spec.sha256:
                    raise DetectorDownloadError(
                        "sha256 mismatch for %s: expected %s, got %s" % (spec.id, spec.sha256, digest)
                    )
            os.replace(part, dest)
            return dest
        except DetectorDownloadCancelled:
            _unlink(part)
            raise
        except Exception as exc:  # noqa: BLE001 - endpoint fallback is the point
            _unlink(part)
            failures.append("%s: %s: %s" % (endpoint, type(exc).__name__, exc))
    raise DetectorDownloadError(
        "detector %s could not be downloaded from any endpoint: %s" % (spec.id, " | ".join(failures) or "no endpoint")
    )
