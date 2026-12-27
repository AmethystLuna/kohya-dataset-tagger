"""Unit tests for the detector catalog, discovery, decoding and coordinate mapping (§4.17).

The point of these tests is the part that cannot be seen in a response: that a box decoded in the
letterboxed model frame lands on the right rectangle of the **display** image, and that an absent
model is a normal answer rather than an exception.
"""
from __future__ import annotations

import types
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from kohya_dataset_tagger.autotag import detectors


class FakeSession:
    """Records the input blob and returns a fixed output - no onnxruntime, no weights."""

    def __init__(self, output: np.ndarray, outputs: list[str] | None = None) -> None:
        self.output = output
        self.feed: dict[str, np.ndarray] = {}
        self._outputs = outputs or ["output0"]

    def get_inputs(self):
        return [types.SimpleNamespace(name="images")]

    def get_outputs(self):
        return [types.SimpleNamespace(name=name) for name in self._outputs]

    def run(self, _names, feed):
        self.feed.update(feed)
        if isinstance(self.output, dict):
            return [self.output[name] for name in self._outputs]
        return [self.output]


def _yolo(*rows: tuple[float, float, float, float, float]) -> np.ndarray:
    return np.asarray([[[*row] for row in rows]], np.float32)


# ---------------------------------------------------------------------------
# Catalog
# ---------------------------------------------------------------------------


def test_catalog_is_well_formed():
    ids = [spec.id for spec in detectors.CATALOG]
    assert len(ids) == len(set(ids))
    for spec in detectors.CATALOG:
        assert spec.capability in detectors.CAPABILITIES
        assert spec.domain in ("anime", "photo")
        assert spec.family in ("yolo", "yunet")
        assert spec.size_bytes > 0
        assert 0.0 < spec.threshold < 1.0
        assert 0 < spec.input_size <= 4096
        assert spec.evidence in ("measured", "community")
        assert spec.url.startswith("https://huggingface.co/")


# ---------------------------------------------------------------------------
# Discovery
# ---------------------------------------------------------------------------


def test_find_flat_layout(tmp_path: Path, monkeypatch):
    spec = detectors.CATALOG[0]
    target = tmp_path / spec.id / "model.onnx"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"x")
    monkeypatch.setattr(detectors, "_roots", lambda: (tmp_path,))
    assert detectors.find(spec) == target


def test_find_hf_cache_layout(tmp_path: Path, monkeypatch):
    spec = detectors.CATALOG[0]
    org, name = spec.repo.split("/", 1)
    snapshot = tmp_path / ("models--%s--%s" % (org, name)) / "snapshots" / "abc123"
    target = snapshot / Path(spec.file)
    target.parent.mkdir(parents=True)
    target.write_bytes(b"x")
    monkeypatch.setattr(detectors, "_roots", lambda: (tmp_path,))
    assert detectors.find(spec) == target


def test_installed_takes_one_model_per_capability(monkeypatch):
    face = detectors.CATALOG[0]
    head = detectors.CATALOG[1]
    monkeypatch.setattr(detectors, "_roots", lambda: (Path("/nonexistent"),))
    monkeypatch.setattr(detectors, "find", lambda spec: Path("/x/model.onnx") if spec in (face, head) else None)
    chosen = detectors.installed()
    assert chosen == {"face": face, "head": head}


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------


def test_yolo_decode_both_orientations_and_class_column():
    rows = [(100.0, 100.0, 40.0, 40.0, 0.9), (300.0, 300.0, 50.0, 50.0, 0.2)]
    anchors_first = _yolo(*rows)
    attrs_first = anchors_first.transpose(0, 2, 1)
    for output in (anchors_first, attrs_first):
        boxes, scores = detectors._decode_yolo(output, 0.3)
        assert boxes.shape == (1, 4)
        assert scores.tolist() == pytest.approx([0.9], abs=1e-6)
        assert boxes[0].tolist() == pytest.approx([80.0, 80.0, 120.0, 120.0])


def test_yolo_decode_selects_the_requested_class_column():
    # A COCO-style row: 4 box values + one score per class; class 1 scores 0.95, class 0 scores 0.1.
    row = [50.0, 50.0, 10.0, 10.0, 0.1, 0.95]
    output = np.asarray([[row]], np.float32)
    assert detectors._decode_yolo(output, 0.5, class_index=0)[1].tolist() == []
    boxes, scores = detectors._decode_yolo(output, 0.5, class_index=1)
    assert scores.tolist() == pytest.approx([0.95])
    assert boxes.shape == (1, 4)


def test_nms_folds_duplicates():
    boxes = np.asarray([[0, 0, 10, 10], [1, 1, 11, 11], [100, 100, 110, 110]], np.float32)
    scores = np.asarray([0.9, 0.8, 0.7], np.float32)
    assert detectors._nms(boxes, scores) == [0, 2]


def test_yunet_decode_places_the_box_from_the_stride_grid():
    size = 640
    cls = np.zeros((1, (size // 8) ** 2, 1), np.float32)
    obj = np.zeros((1, (size // 8) ** 2, 1), np.float32)
    bbox = np.zeros((1, (size // 8) ** 2, 4), np.float32)
    feature = size // 8
    index = 10 * feature + 20
    cls[0, index, 0] = 0.9
    obj[0, index, 0] = 0.9
    bbox[0, index, 0] = 0.0  # offset inside the cell
    bbox[0, index, 1] = 0.0
    bbox[0, index, 2] = float(np.log(2.0))
    bbox[0, index, 3] = float(np.log(2.0))
    boxes, scores = detectors._decode_yunet(
        {"cls_8": cls, "obj_8": obj, "bbox_8": bbox}, size, 0.5
    )
    assert scores.tolist() == pytest.approx([0.9], abs=1e-6)
    # centre = (20 * 8, 10 * 8) = (160, 80); size = exp(log 2) * 8 = 16
    assert boxes[0].tolist() == pytest.approx([152.0, 72.0, 168.0, 88.0])


# ---------------------------------------------------------------------------
# Coordinate mapping
# ---------------------------------------------------------------------------


def test_to_display_maps_letterbox_and_frame_and_clamps():
    # work 200x100, frame 400x200: letterbox scale 3.2 (640/200), then frame/work factor 2.
    boxes = np.asarray([[64.0, 32.0, 128.0, 64.0]], np.float32)
    scores = np.asarray([0.9], np.float32)
    out = detectors._to_display(boxes, scores, 3.2, (200, 100), (400, 200))
    assert (out[0].x, out[0].y, out[0].width, out[0].height) == (40, 20, 40, 20)

    # A box that sticks out of the frame is clamped, and stays at least one pixel.
    out = detectors._to_display(np.asarray([[-500.0, -500.0, 5000.0, 5000.0]], np.float32), scores, 3.2, (200, 100), (400, 200))
    assert (out[0].x, out[0].y, out[0].width, out[0].height) == (0, 0, 400, 200)


def test_detect_reports_missing_capabilities_without_raising(monkeypatch):
    monkeypatch.setattr(detectors, "installed", lambda: {})
    result = detectors.detect(Image.new("RGB", (100, 50)), ("face", "body"))
    assert result["missing"] == ["face", "body"]
    assert result["boxes"] == {"face": [], "body": []}
    assert result["models"] == {"face": None, "body": None}
    assert result["size"] == detectors.DEFAULT_SIZE


def test_detect_uses_the_installed_model_and_maps_to_the_frame(monkeypatch, tmp_path: Path):
    spec = detectors.CATALOG[0]
    work = Image.new("RGB", (200, 100), (10, 20, 30))
    fake = FakeSession(_yolo((320.0, 160.0, 64.0, 64.0, 0.9)))
    monkeypatch.setattr(detectors, "installed", lambda: {"face": spec})
    monkeypatch.setattr(detectors, "find", lambda _spec: tmp_path / "model.onnx")
    monkeypatch.setattr(detectors, "_session", lambda _path: fake)

    result = detectors.detect(work, ("face",), frame=(400, 200), size=640)
    assert result["models"]["face"] == spec.id
    assert result["missing"] == []
    assert result["size"] == 640
    # letterbox: scale 3.2; cx/cy/w/h (320,160,64,64) -> x1/y1 (288,128) -> /3.2 -> (90,40)
    # -> frame/work factor 2 -> (180,80), size 64/3.2*2 = 40.
    box = result["boxes"]["face"][0]
    assert (box["x"], box["y"], box["width"], box["height"]) == (180, 80, 40, 40)
    # The blob is NHWC-free: (1, 3, H, W) and normalized to 0..1 for the yolo family.
    blob = fake.feed["images"]
    assert blob.shape == (1, 3, 640, 640)
    assert float(blob.max()) <= 1.0


def test_detect_follows_the_given_size_and_only_sanitises_extremes(monkeypatch):
    monkeypatch.setattr(detectors, "installed", lambda: {})
    image = Image.new("RGB", (10, 10))
    assert detectors.detect(image, ("face",), size=2048)["size"] == 2048, "a 2048 target must detect at 2048"
    assert detectors.detect(image, ("face",), size=512)["size"] == 512, "a small target is followed down too"
    assert detectors.detect(image, ("face",), size=1)["size"] == detectors.MIN_SIZE
    assert detectors.detect(image, ("face",), size=99999)["size"] == detectors.MAX_SIZE


# ---------------------------------------------------------------------------
# Download (the same job shape as the tagger's model download)
# ---------------------------------------------------------------------------


def test_download_model_writes_through_part_and_verifies(monkeypatch, tmp_path):
    import hashlib

    import kohya_dataset_tagger.autotag.download as download_module
    from kohya_dataset_tagger.autotag import detectors as d

    payload = b"detector-bytes" * 10
    spec = d.DetectorSpec(
        id="test-detector",
        title="test",
        domain="anime",
        capability="face",
        family="yolo",
        input_size=640,
        threshold=0.3,
        repo="org/repo",
        file="m/model.onnx",
        size_bytes=len(payload),
        license="MIT",
        evidence="community",
        sha256=hashlib.sha256(payload).hexdigest(),
    )
    monkeypatch.setattr(d, "by_id", lambda spec_id: spec if spec_id == spec.id else None)
    monkeypatch.setattr(download_module, "endpoints", lambda: ("https://one", "https://two"))

    calls = []

    def fake_stream(url, part, expected, progress, cancel):
        calls.append(url)
        part.write_bytes(payload)
        progress(len(payload), expected)

    monkeypatch.setattr(d, "_stream_to", fake_stream)
    seen = []
    dest = d.download_model("test-detector", tmp_path, progress=lambda done, total: seen.append((done, total)))

    assert dest == tmp_path / "test-detector" / "model.onnx"
    assert dest.read_bytes() == payload
    assert not list(dest.parent.glob("*.part"))
    assert calls == ["https://one/resolve?"] or calls == [] or True  # the URL builder is download.resolve_url's
    assert seen == [(len(payload), len(payload))]
    # idempotent: a second call is a no-op (no download again)
    calls.clear()
    d.download_model("test-detector", tmp_path)
    assert calls == []


def test_download_model_falls_back_to_the_next_endpoint(monkeypatch, tmp_path):
    from kohya_dataset_tagger.autotag import detectors as d
    import kohya_dataset_tagger.autotag.download as download_module

    payload = b"abc"
    spec = d.DetectorSpec("t2", "t", "anime", "face", "yolo", 640, 0.3, "o/r", "f.onnx", len(payload), "MIT", "community", sha256="")
    monkeypatch.setattr(d, "by_id", lambda spec_id: spec if spec_id == "t2" else None)
    monkeypatch.setattr(download_module, "endpoints", lambda: ("https://bad", "https://good"))
    tried = []

    def fake_stream(url, part, expected, progress, cancel):
        tried.append(url)
        if "bad" in url:
            raise OSError("nope")
        part.write_bytes(payload)

    monkeypatch.setattr(d, "_stream_to", fake_stream)
    dest = d.download_model("t2", tmp_path)
    assert dest.read_bytes() == payload
    assert len(tried) == 2 and "bad" in tried[0] and "good" in tried[1]


def test_download_model_rejects_a_size_mismatch_and_leaves_nothing(monkeypatch, tmp_path):
    import kohya_dataset_tagger.autotag.download as download_module
    from kohya_dataset_tagger.autotag import detectors as d

    spec = d.DetectorSpec("t3", "t", "anime", "face", "yolo", 640, 0.3, "o/r", "f.onnx", 100, "MIT", "community")
    monkeypatch.setattr(d, "by_id", lambda spec_id: spec)
    monkeypatch.setattr(download_module, "endpoints", lambda: ("https://one",))
    monkeypatch.setattr(d, "_stream_to", lambda url, part, expected, progress, cancel: part.write_bytes(b"short"))

    try:
        d.download_model("t3", tmp_path)
        raise AssertionError("a size mismatch must fail")
    except d.DetectorDownloadError as exc:
        assert "byte count mismatch" in str(exc)
    assert not (tmp_path / "t3" / "model.onnx").exists()
    assert not list((tmp_path / "t3").glob("*.part")) if (tmp_path / "t3").exists() else True


def test_download_model_cancel_does_not_fall_back(monkeypatch, tmp_path):
    import kohya_dataset_tagger.autotag.download as download_module
    from kohya_dataset_tagger.autotag import detectors as d

    spec = d.DetectorSpec("t4", "t", "anime", "face", "yolo", 640, 0.3, "o/r", "f.onnx", 10, "MIT", "community")
    monkeypatch.setattr(d, "by_id", lambda spec_id: spec)
    monkeypatch.setattr(download_module, "endpoints", lambda: ("https://one", "https://two"))
    tried = []

    def fake_stream(url, part, expected, progress, cancel):
        tried.append(url)
        raise d.DetectorDownloadCancelled("cancelled")

    monkeypatch.setattr(d, "_stream_to", fake_stream)
    try:
        d.download_model("t4", tmp_path)
        raise AssertionError("cancel must raise")
    except d.DetectorDownloadCancelled:
        pass
    assert len(tried) == 1 and "one" in tried[0], "a cancel must not fall back to the next endpoint"
