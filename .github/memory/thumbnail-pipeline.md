---
name: thumbnail-pipeline
description: Performance-first thumbnail pipeline: PIL draft fast decode + LANCZOS scaling + disk cache + 2x DPR, plus the gallery's bounded loading window (2026-11-08)
metadata:
  type: topic
---

# Thumbnail Pipeline

## What it is

Decision #4 is performance first, while keeping visuals as sharp as possible. The two do not conflict here —
the fast part comes from **decoding less**, and the sharp part from **correct resampling and pixel density**.

## The four design points

### 1. Decode less: JPEG uses `draft()`, PNG has no choice

```python
im = Image.open(path)
im.draft("RGB", (target, target))   # JPEG only: let libjpeg emit 1/2, 1/4, 1/8 dimensions directly via DCT scaling
im = ImageOps.exif_transpose(im)    # portrait shots from phones/cameras
im.thumbnail((target, target), Image.LANCZOS)
```

`draft()` is an order-of-magnitude speedup for JPEG: a 4000×3000 JPEG producing a 320px thumbnail
does not need to decode all 12 million pixels. **PNG has no equivalent mechanism**, so it must be fully decoded before scaling —
when a dataset has many PNGs this is the bottleneck, and it is also why point 3 below has to exist.

### 2. Sharp: LANCZOS + 2x pixel density

- Resampling is always `Image.LANCZOS` (the sharpest general choice; `BILINEAR`/`NEAREST` are visibly blurry)
- Thumbnails are generated at **2x DPR**: a cell displayed at 160px in CSS gets a 320px image.
  This is the main place where keeping visuals as sharp as possible lands — a 1x thumbnail is guaranteed to look soft on a high-DPI screen.
- No sharpening (`UnsharpMask`): downscaling is already a low-pass filter, so extra sharpening only rings at edges,
  and in the tag-editing view the user needs to judge detail, not look at something pretty

### 3. Disk cache: decode once, reuse for a long time

    <cache_root>/<key>.webp
    key = sha1(absolute path | mtime_ns | file size | target size | pipeline version)[:16]

- A hit goes straight to `send_file` and **never touches Pillow** — this is the dividing line for how fast refreshing the page feels
- The pipeline version is written into the key: change the scaling algorithm or size and everything is invalidated, with no manual cache clearing
- Response headers `ETag: <key>` + `Cache-Control: public, max-age=31536000, immutable`,
  saving the browser another round trip
- On a hit, `os.utime` touches the file for the LRU eviction below to use

**Eviction policy**: cap by total size (2 GB by default), and when over the cap delete from oldest atime to newest.
Do not evict by file count — thumbnail sizes vary widely with the source image size.

### 4. Preserve the alpha channel

A dataset may contain images with alpha, and the trainer's subsets have an `alpha_mask` option —
users need to **see which images have alpha from the thumbnail alone**.

- Has alpha: keep alpha, the frontend draws a checkerboard behind it; cache format is WebP (supports alpha, much smaller than PNG)
- No alpha: WebP as well
- Do **not** convert every PNG to an opaque JPEG the way the trainer does (`training-ui/server.js:1815`) —
  that hides alpha from the user, and alpha is exactly the information `alpha_mask` needs

## How to use it

- Thumbnail sizes are **constants**; do not make them request parameters (otherwise arbitrary sizes shatter the cache):
  `GRID_THUMB = 320`, `PREVIEW_THUMB = 1600`
- Generation goes through a `ThreadPoolExecutor`: Pillow **releases the GIL** during decode and resampling,
  so threads really run in parallel and no multiprocessing is needed
- Concurrent requests for the same key must be coalesced (per-key lock or a future table), otherwise the first screen decodes the same image repeatedly
- The cache directory defaults to the system temp area or a configurable path outside the repo; do **not** put it inside a dataset directory
  (it would pollute `image_dir` and violate [dataset-contract](dataset-contract.md))

## Frontend: the queue serves what is on screen first

The gallery loader (`web/js/gallery.js`) caps concurrent thumbnail requests at `THUMB_CONCURRENCY = 6`
and prefetches 400px past the viewport. One screen queues far more than six tiles, so **the order the
queue drains in is what the user experiences** - and since 2026-11-08 so is **which tiles reach it at
all**.

### The loading window (2026-11-08)

Until this round every tile was watched by two `IntersectionObserver`s (a 400px one to queue, a
zero-margin one to rank). Chrome recomputes the intersection of **every** observed target on every
scroll frame, so the cost of a scroll grew with the folder: with "include subdirectories" on a few
thousand images, scrolling turned into a slideshow and the thumbnail stream looked stuck. Measured
2026-11-08, headless Chrome, 1280x900, 10 000 tiles in one recursive listing, a 500px scroll step:
p95 **83 ms** per frame with the two per-tile observers, **33 ms** with the window below, 17 ms with
nothing loading at all.

The window reads the layout once per layout change - one `getBoundingClientRect()` per card/tile,
8-14 ms at 10 000 tiles - and then answers "what is near the viewport" with a binary search on
`container.scrollTop` + `clientHeight`: O(log n) per frame, whatever the folder holds. It hands the
tiles inside `[scrollTop - 400, scrollTop + clientHeight + 400]` to the loader, marks the ones inside
the viewport as `onScreen` in the same call (that is the ranking), and **demotes** a tile that scrolls
back out (`prioritize(img, false)`) - the job the zero-margin observer used to do. A folder's nine-grid
previews travel with their card, as one unit.

Re-measuring is triggered by a render, a filter pass (`figure.hidden` re-packs the grid) and the
container's own `ResizeObserver` (a dragged side panel changes the column count without a scroll).
Scrolling never re-measures; it only re-applies the window.

Re-run the numbers with `node tools/measure_gallery_loading.mjs --tiles 10000 --steps 40`: it serves the
real `web/` tree plus a canned `/api/*` (N synthetic images, real PNG thumbnails), drives the real
`#recursive-toggle` and scrolls `#gallery`, and prints the frame distribution, the thumbnails served and
the tile geometry. No backend, no dataset, no Python.

### Two things the old mechanism also got wrong

- **`loading="lazy"` is not a safety net, it is a deadlock.** A lazy image that is hidden (a filter
  pass) or scrolled far away before its request starts **never fires `load` or `error`** (measured in
  Chrome). The loader's slot for it is never returned, and six such tiles stop every thumbnail on the
  page for good. The loader is the only gate; gallery thumbnails carry no `loading` hint.
- **The thumbnail must not sit in flow.** `.tile-img` is `position: absolute; inset: 0` inside its
  `.tile-frame`: a replaced element's box changes when its bitmap arrives, and while it is in flow that
  size change invalidates layout for every ancestor - one full grid layout (~270 ms at 10 000 tiles)
  per arriving thumbnail. Measured: p95 450 ms per frame in flow, 33 ms out of flow; the trace says
  "LayoutInvalidationTracking | Size changed | IMG.tile-img".

### The decoded-bitmap budget (2026-11-08)

The loader bounds the *requests*; nothing bounded the *memory*. Every tile the user had scrolled
past kept its `src`, so a 10 000 image listing piled up thousands of decoded bitmaps (measured with
the probe: 876 after 120 scroll steps), each ~250-410 KB - hundreds of megabytes, and the tab dies.

So `gallery.js` keeps a resident budget with two watermarks: **160 while settled** and **280 as the
hard ceiling** (`THUMB_RESIDENT_BUDGET` / `THUMB_RESIDENT_HIGH`). Allocation is the loading window;
reclaim takes the bitmaps farthest from the viewport first, and **never** anything inside the window's
zone (viewport + the 400px bands either side), so eviction can never fight the loader.

**Reclaim is batched, and that is the whole design constraint.** Dropping one bitmap costs a grid
layout in this DOM (~80-270 ms at 10 000 tiles), so reclaiming per image on the scroll path measured
p95 **350-500 ms** per frame - it undid the whole round. Reclaim therefore runs in one batch either
when the high watermark is crossed or 250 ms after scrolling stops, whichever comes first. Measured
after the change: p95 **33 ms** (the same as with nothing loading), decoded bitmaps never above 280
while scrolling and 160 once still, 9 of 120 scroll steps carrying a batch hitch.

Scrolling back to a reclaimed tile re-requests it; the response is an immutable HTTP-cache hit
(`Cache-Control: public, max-age=31536000, immutable`), not a re-decode of the original.

### What must not change back

Do not make the queue strictly first-in-first-out, do not go back to one observer (or one queued
request) per tile, do not drop the demotion, and do not put `loading="lazy"` or an in-flow thumbnail
back. Criteria: `test/fixtures/gallery_scroll_harness.mjs` (a real geometry model driven through
`container.scrollTop`: a 2000-tile level must not queue the whole level, on-screen overtakes prefetch,
a tile scrolled back out is demoted, folder cards follow the same rules, the decoded set stays between
the watermarks with reclaim batched off the scroll path, and the window's zone is never reclaimed),
`thumb_loader_harness.mjs` (the ranking itself), and the CSS / `loading` criteria in
`test/test_web_gallery.py` and `test_web_contract.py`. Each was falsified (queue everything, drop the
demotion, restore `loading="lazy"`, put the image back in flow, reclaim per image, remove the zone
protection, forget the re-request - each turns a criterion red).

Why, the measurements and the known limits: [changelog/gallery-loading-window](../changelog/gallery-loading-window.md);
the 2026-09-20 ranking round it extends: [changelog/gallery-scroll-priority](../changelog/gallery-scroll-priority.md).

---

Related: [dataset-contract](dataset-contract.md), [scope-and-decisions](scope-and-decisions.md)
