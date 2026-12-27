"""Detection suggestions for the crop dialog: POST /api/crop/detect (p0-spec §4.17 supplement).

What this is
------------
A **read-only** suggestion endpoint: one image in, up to three lists of boxes out (face / head /
body) in the image's display coordinates, plus the catalog of detector models and which of them are
installed here. Nothing is written, no cache is touched, and the archive contract of §4.17 is not
involved at all - the dialog applies a candidate to its crop box and the ordinary
`POST /api/crop/apply` writes the file.

Why a router of its own rather than one more route in `api/crop.py`
-------------------------------------------------------------------
`api/crop.py` freezes exactly one response shape for one writer, and test_web_crop.py reads that
module's return block to prove it. A second, differently shaped response in the same file would make
"the crop response" ambiguous. This module carries the detector's two questions - "which models do
you have?" and "what do you see in this image?" - and shares nothing with the writer except the
allowlist helpers every path-accepting endpoint uses.

Errors match the apply endpoint: 403 outside the roots, 404 missing, 400 not a file / not an image,
422 for a malformed body. A capability whose model is not installed is **not** an error: it comes
back with an empty list and its name in `missing`, because that is the normal state before the user
downloads a model.
"""
from __future__ import annotations

import logging
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..autotag import detectors
from ..core import paths, scaler
from . import ensure_roots_configured, error_response, resolve_query_path

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["crop"])

__all__ = ["router"]

#: Failures that mean "this file is not an image we can decode" - the same set api/crop.py reports
#: (UnidentifiedImageError is an OSError subclass, but DecompressionBombError only inherits Exception).
_DECODE_ERRORS = (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError)


class DetectTarget(BaseModel):
    """The training resolution the detection size is derived from (never a model input size)."""

    model_config = ConfigDict(extra="forbid")

    width: int = Field(1536, ge=1, le=32768)
    height: int = Field(1536, ge=1, le=32768)


class DetectRequest(BaseModel):
    """Request body for POST /api/crop/detect (§4.17): which boxes to suggest for one image."""

    model_config = ConfigDict(extra="forbid")

    src: str
    kinds: list[str] = Field(default_factory=lambda: list(detectors.CAPABILITIES))
    target: DetectTarget | None = None

    @field_validator("src")
    @classmethod
    def _src_required(cls, value: str) -> str:
        if not str(value).strip():
            raise ValueError("src must not be empty")
        return value

    @field_validator("kinds")
    @classmethod
    def _known_kinds(cls, value: list[str]) -> list[str]:
        if not value:
            raise ValueError("kinds must not be empty")
        unknown = [item for item in value if item not in detectors.CAPABILITIES]
        if unknown:
            raise ValueError("kinds must be a subset of %s" % list(detectors.CAPABILITIES))
        return list(dict.fromkeys(value))


#: Bounds for the derived detection long side; the detector is the authority and clamps to the same
#: pair. Kept here so the API can answer the documented range without reaching into a model run.
DETECT_MIN_SIDE = detectors.MIN_SIZE
DETECT_MAX_SIDE = detectors.MAX_SIZE


def _detect_size(target: DetectTarget | None) -> int:
    """Long side = the training resolution's long side, in full; the pair of bounds is only a sanity
    guard (64..4096) so a typo cannot hand ONNX an absurd square."""
    if target is None:
        return detectors.DEFAULT_SIZE
    return max(DETECT_MIN_SIDE, min(DETECT_MAX_SIDE, max(int(target.width), int(target.height))))


@router.get("/crop/detectors")
def crop_detectors() -> Any:
    """The catalog plus what is installed here - what the panel needs to say "install this"."""
    return {"capabilities": list(detectors.CAPABILITIES), "models": detectors.describe()}


@router.post("/crop/detect")
def crop_detect(payload: DetectRequest) -> Any:
    """Suggest boxes for one image. Reads only: no file is written, no cache is touched.

    The response carries the display size the boxes are in, so the caller never has to re-derive
    the frame (and an EXIF-rotated image cannot be mapped with the raw header size by mistake).
    """
    ensure_roots_configured()
    try:
        src = resolve_query_path(payload.src)
    except paths.PathOutsideRoots as exc:
        return error_response(403, exc.code, str(exc), params=exc.params)
    except FileNotFoundError as exc:
        return error_response(404, "not_found", str(exc), params={"path": str(payload.src)})
    if not src.is_file():
        return error_response(400, "not_a_file", "not a file: %s" % src, params={"path": str(src)})
    if src.suffix.lower() not in paths.IMAGE_EXTS:
        return error_response(
            400,
            "unsupported_image",
            "unsupported image extension: %s" % src.name,
            params={"name": src.name},
        )

    size = _detect_size(payload.target)
    try:
        with Image.open(src) as image:
            # Display size first, from the raw header: the draft() below changes image.size and the
            # frame must stay the one the dialog draws.
            frame = scaler.display_size(image)
            image.draft("RGB", (size, size))
            work = ImageOps.exif_transpose(image).convert("RGB")
            result = detectors.detect(work, payload.kinds, frame=frame, size=size)
    except _DECODE_ERRORS as exc:
        return error_response(400, "decode_failed", "Failed to read image: %s" % exc, params={"path": str(src)})

    logger.info(
        "detect %s (%dx%d) size=%d models=%s missing=%s %dms",
        src.name,
        frame[0],
        frame[1],
        result["size"],
        result["models"],
        result["missing"],
        result["elapsed_ms"],
    )
    return {
        "src": str(src),
        "display_width": frame[0],
        "display_height": frame[1],
        "kinds": list(payload.kinds),
        "boxes": result["boxes"],
        "models": result["models"],
        "missing": result["missing"],
        "size": result["size"],
        "elapsed_ms": result["elapsed_ms"],
    }



# ---------------------------------------------------------------------------
# Download: the same job shape as the tagger's model download (§4.17 supplement)
# ---------------------------------------------------------------------------


@dataclass
class DetectorJob:
    """One in-memory download job. The tagger's AutotagJob is bound to tagging; this is the small
    thing the detector download needs: state, bytes, an error and a cancel flag."""

    job_id: str
    model: str
    total: int
    done: int = 0
    state: str = "running"  # running | done | failed | cancelled
    error: str = ""
    cancelled: bool = False


_JOBS: dict[str, DetectorJob] = {}
_INFLIGHT: dict[str, str] = {}
_JOBS_LOCK = threading.Lock()


class DetectorDownloadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str


class DetectorCancelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str


def _download_root() -> Path | None:
    """Where a downloaded detector lands: the *same* policy as the tagger's model download.

    That policy already answers "never the HF hub cache, always a root the registry searches,
    in-repo models/ before the system-wide directory" (api/autotag.py: _download_root). A second
    answer here would sooner or later put a file where the detector's own discovery never looks.
    """
    from .autotag import _download_root as tagger_download_root

    return tagger_download_root()


def _job_payload(job: DetectorJob) -> dict[str, Any]:
    return {
        "job_id": job.job_id,
        "model": job.model,
        "state": job.state,
        "done": int(job.done),
        "total": int(job.total),
        "error": job.error,
    }


def _run_detector_job(job: DetectorJob, root: Path) -> None:
    """Background-thread body: run the download and always end in a terminal state."""

    def progress(done: int, total: int) -> None:
        job.done = int(done)
        if total > 0:
            job.total = int(total)

    try:
        detectors.download_model(job.model, root, progress=progress, cancel=lambda: job.cancelled)
    except detectors.DetectorDownloadCancelled:
        job.state = "cancelled"
    except Exception as exc:  # noqa: BLE001 - a thread has no HTTP boundary, so it reports state instead
        logger.exception("detector download job %s failed", job.job_id)
        job.state = "failed"
        job.error = "%s: %s" % (type(exc).__name__, exc)
    else:
        job.state = "done"
        job.done = job.total
    finally:
        with _JOBS_LOCK:
            if _INFLIGHT.get(job.model) == job.job_id:
                _INFLIGHT.pop(job.model, None)


@router.post("/crop/detectors/download")
def crop_detector_download(payload: DetectorDownloadRequest) -> Any:
    """Start downloading one detector model: **202** `{job_id}` (§4.17 supplement).

    400 `unknown_model` for an id outside the catalog; 409 `no_model_root` when no model search
    root can hold the file. A second click while the same model is downloading returns the same
    job_id - two threads would write the same .part file.
    """
    spec = detectors.by_id(payload.id.strip())
    if spec is None:
        return error_response(
            400,
            "unknown_model",
            "unknown detector id: %r; available: %s" % (payload.id, sorted(s.id for s in detectors.CATALOG)),
        )
    root = _download_root()
    if root is None:
        return error_response(
            409,
            "no_model_root",
            "no model search root is configured (KOHYA_TAGGER_MODELS), so there is nowhere to put the downloaded model",
        )
    with _JOBS_LOCK:
        current = _INFLIGHT.get(spec.id)
        existing = _JOBS.get(current) if current else None
        if existing is not None and existing.state == "running":
            return JSONResponse(status_code=202, content={"job_id": existing.job_id})
        job = DetectorJob(job_id=uuid.uuid4().hex, model=spec.id, total=spec.size_bytes)
        _JOBS[job.job_id] = job
        _INFLIGHT[spec.id] = job.job_id
    worker = threading.Thread(target=_run_detector_job, args=(job, root), name="detector-dl-%s" % job.job_id[:8], daemon=True)
    worker.start()
    logger.info("detector download job %s: %s -> %s", job.job_id, spec.id, root)
    return JSONResponse(status_code=202, content={"job_id": job.job_id})


@router.get("/crop/detectors/download/status")
def crop_detector_download_status(job_id: str = "") -> Any:
    """Where a detector download is: {state, done, total, error} - polled; there is no SSE here."""
    job = _JOBS.get(job_id)
    if job is None:
        return error_response(404, "unknown_job", "no detector download job with id %r" % (job_id,))
    return _job_payload(job)


@router.post("/crop/detectors/download/cancel")
def crop_detector_download_cancel(payload: DetectorCancelRequest) -> Any:
    """Ask a detector download to stop: 202 `{cancelled}`. Idempotent (a finished job is a no-op)."""
    job = _JOBS.get(payload.job_id)
    if job is None:
        return error_response(404, "unknown_job", "no detector download job with id %r" % (payload.job_id,))
    job.cancelled = True
    return JSONResponse(status_code=202, content={"cancelled": True})
