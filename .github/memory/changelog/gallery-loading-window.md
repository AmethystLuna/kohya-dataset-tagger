---
name: gallery-loading-window
description: 2026-11-08, the gallery's thumbnail stream stopped freezing on big folders - two separate causes (per-tile IntersectionObservers scaling with the folder, and every arriving bitmap re-laying out the whole grid), fixed by a measured loading window plus taking the thumbnail out of flow, and by dropping loading="lazy" which could deadlock the bounded queue for good
metadata:
  type: topic
---

# The gallery loads what is near the viewport, measured (2026-11-08)

Reported as: **"with 'include subdirectories' ticked, a large folder makes the streaming load stall"**.
Two independent defects were behind it, and the first measurement blamed only one of them.

## What was measured, and how

Real headless Chrome (CDP, `--disable-gpu`, 1280x900), the real `web/` tree, a canned `/api/*` that
serves one recursive listing of N synthetic images and real 40x40 PNG thumbnails; the page is driven by
ticking the real `#recursive-toggle` and scrolling `#gallery` in 500px steps, sampling
`requestAnimationFrame` deltas every 120 ms, plus a Chrome timeline trace.

**The probe is committed**: `node tools/measure_gallery_loading.mjs --tiles 10000 --steps 40` prints the
same frame distribution (p50/p95/max, frames over 100 ms), the thumbnails served and the tile geometry.
It needs no backend, no dataset and no Python.

Absolute numbers are pessimistic (headless, software raster). The *differences* are the claims, and each
one is behind a criterion.

| 10 000 tiles, one 500px scroll step | p95 frame | max |
|---|---|---|
| per-tile observers, thumbnails in flow (before) | **450 ms** | 533 ms |
| per-tile observers, thumbnails out of flow | 83 ms | 150 ms |
| measured window, thumbnails out of flow | **33 ms** | 117-217 ms (one hitch, varies per run) |
| no thumbnail loading at all | 17 ms | 33 ms |

| 2 000 tiles | observers | window |
|---|---|---|
| p95 frame | 33 ms | 17 ms |
| 5 000 tiles | 50 ms | 33 ms |

## Cause 1: watching every tile costs more the bigger the folder is

Two `IntersectionObserver`s per tile (a 400px prefetch one and a zero-margin one for the ranking) meant
20 000 observed targets in a 10 000-tile recursive listing, and Chrome recomputes the intersection of
every target on every scroll frame. Capping the observed set proved it: the same grid with only 400
tiles watched scrolled at p95 17 ms.

**The first measurement was wrong, and the trace is what corrected it.** Capping the observers also
capped how many thumbnails got *loaded*, so the "smooth" 17 ms run had almost nothing arriving; it
looked like proof that the observers were the whole cost. The timeline trace showed 42 `Layout` events
totalling 11.4 s - ~270 ms each - and the invalidation that caused them:
`LayoutInvalidationTracking | Size changed | IMG.tile-img`. The observers were real, but secondary.

## Cause 2: every arriving thumbnail re-lays out the whole grid

`.tile-img` was laid out in flow inside `.tile-frame`. A replaced element's box changes when its bitmap
arrives (the intrinsic size goes from "the width/height attributes" to "the decoded image"), and that
size change invalidates layout for every ancestor - which re-lays out the whole gallery grid. At 10 000
tiles that is ~270 ms per arriving thumbnail, which is exactly what "the stream stalls" looks like: the
six slots are working, the page just cannot paint.

Taking the image out of flow (`position: absolute; inset: 0`; the frame already owns the square through
`aspect-ratio` and the border) removes the invalidation entirely - nothing moves visually. That one
declaration took p95 from 450 ms to 83 ms.

## The change

1. **`gallery.js`: a measured loading window replaces the two per-tile observers.**
   `measureWindow()` reads one `getBoundingClientRect()` per card/tile (8-14 ms at 10 000 tiles) after a
   render, a filter pass or a container resize; `bandEntries(margin)` binary searches those tops for
   `[scrollTop - 400, scrollTop + clientHeight + 400]`; `applyWindow()` hands the entries over with
   `request(img, url, onScreen)` and ranks the ones inside the viewport ahead of the prefetches, then
   **demotes** whatever left the viewport (`prioritize(img, false)`) - the job the zero-margin observer
   used to do. Scrolling re-applies the window (O(log n)); only a layout change re-measures. A folder's
   nine previews travel with their card as one unit.
   The `clientHeight === 0` case (a harness DOM, a container not laid out yet) keeps the old behaviour:
   hand everything over and let the loader's cap decide, which is what the two harnesses without
   geometry rely on.
2. **`app.css`: `.tile-img` is out of flow** (`position: absolute; inset: 0`), with the measurement in
   the comment - an in-flow thumbnail re-lays out the grid once per arrival.
3. **Decoded bitmaps are bounded between two watermarks** (`THUMB_RESIDENT_BUDGET` /
   `THUMB_RESIDENT_HIGH`), reclaimed in batches from the far end of the layout, never inside the
   window's zone, and re-requested from the HTTP cache when scrolled back to.
4. **No `loading="lazy"` on gallery thumbnails.** A lazy image that is hidden (a filter pass) or
   scrolled far away before its request starts **never fires `load` or `error`** (measured in Chrome:
   6 visible → 6 loaded, 6 hidden → 0 events, ever). `ThumbLoader` only frees a slot in those two
   handlers, so six such tiles stop every thumbnail on the page **for good**, until a navigation resets
   the loader. The loader is the only gate now.

## The other half: decoded bitmaps had no ceiling (same round)

Bounding the *requests* is not bounding the *memory*. Every tile ever scrolled past kept its `src`, so
the probe measured **876 decoded bitmaps** after 120 scroll steps of a 10 000 image listing -
~250-410 KB each, i.e. hundreds of megabytes.

The naive fix is worse than the disease: dropping one bitmap changes the image's intrinsic size, which
invalidates layout in this grid (**~80-270 ms** at 10 000 tiles). Reclaiming one image per scroll frame
measured p95 **350-500 ms** - the same "stuck" the CSS and window half had just fixed.

So reclaim is a **batched watermark policy**:

- `THUMB_RESIDENT_BUDGET = 160` (settled) and `THUMB_RESIDENT_HIGH = 280` (hard ceiling).
- Allocation is the loading window; reclaim takes the bitmaps **farthest from the viewport band first**
  and never touches the window's zone (viewport + the 400px bands either side), so eviction cannot
  fight the loader (no request -> decode -> evict loop).
- One batch runs when the high watermark is crossed, or 250 ms after scrolling stops, whichever comes
  first. One layout per batch, at a moment the scroll path has finished with the frame.
- A reclaimed tile re-requests when it scrolls back; that is an immutable HTTP-cache hit, not a decode.

Measured after the change (10 000 tiles, 120 scroll steps): p95 **33 ms** - the same as with nothing
loading at all - decoded bitmaps **never above 280** while scrolling and **160** once still, 9 of 120
steps carrying a batch hitch. The probe reports both numbers (`decoded.maxDuringScroll`, `decoded.atEnd`).

## What is deliberately not changed

- `THUMB_CONCURRENCY = 6`, the 400px prefetch margin, `ThumbLoader`'s ranking and its "abandoned
  generation" rule are untouched.
- The gallery still renders every tile (no virtualization): scrolling the empty grid was 17 ms at 10 000
  tiles, so the DOM itself was never the cost, and virtualizing would touch selection, keys, the marquee
  and the scroll memory for no measured gain.
- The backend's recursive listing (~3.5 s for 10 000 images, one JSON response) was left alone: it is a
  separate, single cost before the grid ever appears, not a stall in the stream.

## Evidence

- `test/fixtures/gallery_scroll_harness.mjs` - the real `createGallery` over a fake geometry model
  (one column, 200px rows, a 600px scroll box) driven through `container.scrollTop`: a 2000-tile level
  hands over only the window (and stays bounded after scrolling deep), on-screen overtakes the earlier
  prefetches, a tile scrolled back out is demoted again, a folder card's previews follow the same rules,
  and no gallery thumbnail carries a `loading` hint.
- `test/fixtures/thumb_loader_harness.mjs` - the ranking itself (unchanged).
- `test/test_web_gallery.py::test_thumbnail_box_does_not_depend_on_its_bitmap` - the CSS half.
- `test/test_web_contract.py` / `test/test_web_folder_grid.py` - `loading="lazy"` must not come back.

## Falsification (each break turned a criterion red, then was restored)

1. `bandEntries` replaced by "the whole list": red - "tiles outside the window were queued and started
   once slots freed up". (The first version of that assertion *missed* it: a queued-but-not-started tile
   has no `src`, so the harness had to drain the queue to see the difference.)
2. The demotion loop removed: red - "a tile that scrolled back out of view must lose its priority again".
3. `img.loading = "lazy"` put back: red - "a gallery thumbnail still carries loading=lazy".
4. `position: absolute` removed from `.tile-img`: red - "the thumbnail must be out of flow, or every
   arriving bitmap re-lays out the whole grid".
5. The batch reclaim made a no-op: red - "an idle gallery must settle at the low watermark".
6. The zone protection removed from `reclaimThumbnails`: red - "the tiles in the loading window were
   reclaimed".
7. `requested.delete(img)` dropped from the eviction: red - "a reclaimed tile must be requested again
   when it scrolls back into the window".
8. The reclaim moved onto the scroll path (every image over the low watermark): red - "reclaim ran
   before the high watermark, so it is sitting on the scroll path".

## Known limits

- The measured geometry is a snapshot: a layout change that comes from neither a render, a filter pass
  nor the container's `ResizeObserver` (a web font swapping the caption line height, say - this UI loads
  no web fonts) would leave the boxes stale until the next scroll... which does not re-measure. The
  window would still be off by at most that shift, and the prefetch margin absorbs small ones.
- `container.clientHeight === 0` still means "hand everything over", so a container that is genuinely
  not laid out yet queues the whole level once. In the app the gallery is always laid out.
- A batch reclaim still costs one grid layout (~80-270 ms at 10 000 tiles), so a very long continuous
  scroll shows one hitch roughly every 20 screens (one batch per 120 reclaimed bitmaps). It is off the
  scroll path, but it is not free - cheaper would mean finding an eviction that does not invalidate
  layout, and `contain: size` on the image was measured not to do it (p95 383 ms with per-image reclaim).
- The watermarks are counts, not bytes: 160 bitmaps of a 320x320 square is ~64 MB, of a 320x213
  thumbnail ~40 MB. There is no per-image size feedback, so the real ceiling moves with the aspect mix.
- Numbers are from headless Chrome with a canned API; a GPU browser on a real dataset has not been
  measured (the same gap the folder grid has always had).
