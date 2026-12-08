/**
 * Gallery: thumbnail grid, multi selection (click / ctrl / shift / marquee),
 * keyboard navigation and caption-presence badges.
 *
 * Hard performance rules (decision #4 in the spec):
 *  - the gallery never requests the original image; every <img> src comes from
 *    thumbUrl(path, THUMB_SIZE.GRID) which is /api/images/thumb?size=grid;
 *  - at most THUMB_CONCURRENCY thumbnail requests are in flight at a time, so a
 *    219 entry directory can never open 219 sockets;
 *  - which tiles reach that queue is decided by a **measured window** (see the
 *    loading-window block in createGallery), not by one IntersectionObserver per
 *    tile: per-tile observers made every scroll frame cost more the bigger the
 *    folder was, and a recursive listing of a few thousand images froze the page
 *    while the queue starved;
 *  - a tile the user has scrolled onto is served before the tiles that are only
 *    inside the prefetch margin, so the first screen's backlog never outranks
 *    what is actually on screen;
 *  - switching directories drops every img src and abandons queued requests;
 *  - since section 4.13 the same container also renders one card per sub
 *    directory (a 3x3 grid of that directory's own thumbnails) whenever the
 *    caller passes dirs in - the folder-only level of the dataset.
 */

import { thumbUrl, THUMB_SIZE } from "./api.js";
import { t } from "./strings.js";
import { samePath, revealRow } from "./navscroll.js";

export const THUMB_CONCURRENCY = 6;

/**
 * How many decoded thumbnails a settled gallery keeps (the low watermark).
 *
 * A grid thumbnail is at most 320x320 px (GRID_THUMB, 2x DPR) and a decoded
 * bitmap costs 4 bytes per pixel: ~410 KB worst case, ~250 KB typical. 160 of
 * them cap the tab at roughly 40-64 MB. Without a budget the gallery kept every
 * tile it had ever scrolled past - one screen is ~12 tiles, so a 10 000 image
 * recursive listing accumulated thousands of decoded bitmaps and the tab died.
 *
 * Reclaiming a decoded bitmap is NOT free: dropping its src changes the image's
 * intrinsic size, which invalidates layout, and in a 10 000 tile grid one such
 * layout is ~80-270 ms. Measured 2026-11-08: reclaiming per image while scrolling
 * brought the p95 frame back to 350-500 ms. So reclaim happens in BATCHES, at
 * the high watermark below or 250 ms after scrolling stops (see scheduleReclaim),
 * never one image at a time on the scroll path.
 */
export const THUMB_RESIDENT_BUDGET = 160;

/**
 * When a continuous scroll pushes past this many decoded bitmaps, the batch
 * reclaim runs immediately instead of waiting for the scroll to stop. The gap to
 * the low watermark is what makes reclaim one layout per batch, and it is the
 * tab's hard ceiling: 280 bitmaps is ~70-115 MB.
 */
export const THUMB_RESIDENT_HIGH = 280;

/** How long the gallery must be still before it reclaims down to the low watermark. */
const THUMB_RECLAIM_IDLE_MS = 250;

const ROOT_MARGIN_PX = 400;
const MARQUEE_MIN_PX = 4;
const THUMB_PLACEHOLDER_PX = 320;

/**
 * Put one record where it belongs: whatever the user is looking at is served
 * before what is only near the viewport, and inside a band the requests keep
 * the order they arrived in.
 */
function rankRequest(queue, rec) {
  const index = queue.indexOf(rec);
  if (index >= 0) queue.splice(index, 1);
  if (!rec.onScreen) {
    queue.push(rec);
    return;
  }
  let target = 0;
  while (target < queue.length && queue[target].onScreen) target += 1;
  queue.splice(target, 0, rec);
}

/** Bounded-concurrency thumbnail loader. Abandoned generations are ignored. */
export class ThumbLoader {
  constructor(limit) {
    this.limit = limit || THUMB_CONCURRENCY;
    this.active = 0;
    this.queue = [];
    this.generation = 0;
  }

  reset() {
    this.generation += 1;
    for (const rec of this.queue) rec.img.removeAttribute("src");
    this.queue = [];
    this.active = 0;
  }

  /**
   * Queue one thumbnail. onScreen marks a tile the user is looking at right
   * now: it goes ahead of every tile that is merely inside the prefetch margin,
   * so a scroll after the first screen was queued does not wait behind
   * prefetches the user has already passed.
   */
  request(img, url, onScreen) {
    const rec = { img, url, generation: this.generation, onScreen: onScreen === true };
    rankRequest(this.queue, rec);
    this.pump();
  }

  /**
   * Re-rank a request that is still waiting. A request already in flight cannot
   * be reordered, so an image that is not waiting is a no-op (false).
   */
  prioritize(img, onScreen) {
    const rec = this.queue.find((item) => item.img === img);
    if (!rec) return false;
    rec.onScreen = onScreen === true;
    rankRequest(this.queue, rec);
    return true;
  }

  pump() {
    while (this.active < this.limit && this.queue.length > 0) {
      const rec = this.queue.shift();
      if (rec.generation !== this.generation) continue;
      const img = rec.img;
      this.active += 1;
      const done = () => {
        if (rec.generation !== this.generation) return;
        this.active = Math.max(0, this.active - 1);
        this.pump();
      };
      // A tile whose bitmap has not arrived must not look like an image with no
      // pixels: it wears the animated loading surface (.is-loading) until load
      // or error fires, and fades in once it has one.
      img.classList.remove("is-error", "is-loaded");
      img.classList.add("is-loading");
      img.addEventListener("load", () => {
        img.classList.remove("is-loading");
        img.classList.add("is-loaded");
        done();
      }, { once: true });
      img.addEventListener("error", () => {
        img.classList.remove("is-loading");
        img.classList.add("is-error");
        done();
      }, { once: true });
      img.src = rec.url;
    }
  }
}

/**
 * Paint one caption badge from a caption state. An unknown (or absent) state is
 * the default a freshly built tile starts in, so makeBadge reuses it too.
 */
function paintBadge(badge, state) {
  if (!state || state.exists === null || state.exists === undefined) {
    badge.className = "badge badge-unknown";
    badge.textContent = "?";
    badge.title = t("gallery.badgeUnknown");
    return;
  }
  if (state.exists) {
    badge.className = "badge badge-present";
    badge.textContent = "\u2713";
    badge.title = t("gallery.badgePresent");
  } else {
    badge.className = "badge badge-missing";
    badge.textContent = "!";
    badge.title = t("gallery.badgeMissing");
  }
}

function makeBadge() {
  const badge = document.createElement("span");
  paintBadge(badge, null);
  return badge;
}

function makeTile(item, index, onError) {
  const figure = document.createElement("figure");
  figure.className = "tile";
  figure.dataset.path = item.path;
  figure.dataset.index = String(index);

  const frame = document.createElement("div");
  frame.className = "tile-frame";

  const img = document.createElement("img");
  img.className = "tile-img";
  // Deliberately NOT loading="lazy": the loader is the only gate that decides
  // what is fetched, and a lazy image that is hidden (a filter pass) or was
  // scrolled away from before its request starts never fires load or error at
  // all (measured in Chrome, 2026-11-08). The loader's slot for it would never
  // come back, and six such tiles stop every thumbnail on the page for good.
  img.decoding = "async";
  img.width = THUMB_PLACEHOLDER_PX;
  img.height = THUMB_PLACEHOLDER_PX;
  // The figcaption below repeats the file name, so announcing it here too would
  // read every tile twice; the alt stays empty and the caption carries the name.
  img.alt = "";
  img.title = item.name;
  img.addEventListener("error", () => onError(item));

  const badge = makeBadge();
  const idxLabel = document.createElement("span");
  idxLabel.className = "tile-index";
  idxLabel.textContent = String(index + 1);

  frame.append(img, badge, idxLabel);
  const caption = document.createElement("figcaption");
  caption.className = "tile-name";
  caption.textContent = item.name;
  figure.append(frame, caption);
  return { figure, img, badge };
}

/** The two locale-dependent strings on a sub-directory card (section 4.13). */
function paintDirCard(card, count, dir) {
  card.title = t("folder.openTitle", { name: dir.name });
  count.textContent = t("browse.dirImageCount", { n: dir.image_count });
}

/**
 * Section 4.13: one sub directory as a card - a 3x3 grid of that directory's
 * own thumbnails plus its name and image count.
 *
 * It is a real <button>: Enter and Space reach it without any extra key
 * handling, and the gallery's own click handler ignores it (it looks for
 * .tile), so the two kinds of cards never interfere.
 */
function makeDirCard(dir, onOpenDir) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "dir-card";
  card.dataset.path = dir.path;

  const thumbs = document.createElement("span");
  const samples = Array.isArray(dir.preview_images) ? dir.preview_images : [];
  // Section 4.13: the mosaic follows how many thumbnails the folder can offer -
  // one image fills the card, two to four make a 2x2, five and up a 3x3 - so a
  // one-image folder is not a tiny square in the corner of an empty 3x3.
  const side = samples.length >= 5 ? 3 : (samples.length >= 2 ? 2 : 1);
  thumbs.className = "dir-thumbs dir-thumbs-" + side;
  const images = [];
  for (const sample of samples.slice(0, side * side)) {
    const img = document.createElement("img");
    img.className = "dir-thumb";
    // Same reason as the tiles: the loader decides, and a lazy image that never
    // fires load/error would keep its slot forever.
    img.decoding = "async";
    img.alt = "";
    img.dataset.path = sample;
    img.addEventListener("error", () => { img.classList.add("is-error"); });
    thumbs.append(img);
    images.push(img);
  }

  const name = document.createElement("span");
  name.className = "dir-name";
  name.textContent = dir.name;
  const count = document.createElement("span");
  count.className = "dir-count";
  paintDirCard(card, count, dir);

  card.append(thumbs, name, count);
  card.addEventListener("click", () => onOpenDir(dir.path, dir));
  return { card, images, count };
}

export function createGallery(options) {
  const container = options.container;
  const marqueeEl = options.marquee;
  const centerPanel = options.centerPanel || container.parentElement;
  const onSelectionChange = options.onSelectionChange || (() => {});
  const onActiveChange = options.onActiveChange || (() => {});
  const onThumbError = options.onThumbError || (() => {});
  const onOpen = options.onOpen || (() => {});
  const onOpenDir = options.onOpenDir || (() => {});

  const loader = new ThumbLoader(options.thumbConcurrency);
  //: The settled ceiling, and the emergency one it reclaims from. Overridable
  //: like the concurrency cap, because a criterion needs a budget it can reach in
  //: a few scrolls; the gap keeps its shape (one batch, at most 1.75x the low).
  const residentBudget = Number(options.thumbResidentBudget) > 0
    ? Math.floor(Number(options.thumbResidentBudget))
    : THUMB_RESIDENT_BUDGET;
  const residentHigh = Math.max(residentBudget + 24, Math.round(residentBudget * 1.75));
  const tiles = new Map();
  let items = [];
  let dirs = [];
  let dirImgs = [];
  let dirCards = new Map();
  let visible = [];
  let selected = new Set();
  let activePath = null;
  let cursorIndex = -1;
  let anchorIndex = -1;
  let suppressClick = false;
  // ---- the loading window ------------------------------------------------
  //
  // Why not one IntersectionObserver per tile: Chrome recomputes the
  // intersection of EVERY observed target on every scroll frame, so watching the
  // tiles individually made the cost of a scroll grow with the number of images
  // in the folder. Measured 2026-11-08, headless Chrome 1280x900, 10 000 tiles in
  // one recursive listing, a 500px scroll step (p95 frame):
  //
  //   before (in-flow thumbnail, two observers per tile)   450 ms
  //   with .tile-img out of flow (see app.css)              83 ms
  //   ...and this window instead of the per-tile observers   33 ms
  //   nothing loading at all                                17 ms
  //
  // Two costs, not one: each arriving thumbnail re-laid out the whole grid (a
  // replaced element's box changes when its bitmap lands), and the observers then
  // added their own per-target cost on top. Half a second per frame is what "the
  // gallery stops loading" looks like - the page cannot paint, so the six
  // thumbnails in flight crawl. The CSS half is in app.css; this is the other.
  //
  // The window asks the layout once per layout change - one
  // getBoundingClientRect() per card/tile, measured 8-14 ms at 10 000 tiles - and
  // then answers "what is near the viewport" with a binary search on the scroll
  // position: O(log n) per frame, whatever the folder holds. Bounded concurrency,
  // the 400px prefetch margin, "on screen first" and the demotion of a tile that
  // scrolls back out are all unchanged.

  //: [{ el, imgs, top, bottom }] in layout order; rebuilt when the layout may
  //: have changed (a render, a filter pass, a resize), never on scroll.
  let windowEntries = [];
  //: The tops of windowEntries, in the same order - the binary search's input.
  let entryTops = [];
  let windowDirty = false;
  let windowFrame = 0;
  let reclaimFrame = 0;
  let idleReclaim = 0;
  let resizeWatcher = null;
  //: Images already handed to the loader. The window runs again on every scroll,
  //: so an entry that leaves the band and comes back must not be requested twice.
  const requested = new WeakSet();
  //: Images the loader currently treats as on screen. A tile that scrolls back
  //: out has to fall behind the prefetches again, exactly as the zero-margin
  //: observer used to tell it, so the window says so on the next pass.
  let prioritized = new Set();
  //: Images whose bitmap is in the page right now (load finished, not reclaimed).
  //: This is the set the resident budget caps.
  const resident = new Set();
  //: img -> its index in windowEntries, rebuilt by measureWindow. Used to rank a
  //: resident bitmap by how far from the viewport its tile sits.
  let entryIndexOf = new WeakMap();

  /** The one place that reads the layout: content-space boxes for every card and tile. */
  function measureWindow() {
    windowDirty = false;
    const containerBox = container.getBoundingClientRect ? container.getBoundingClientRect() : null;
    const originTop = containerBox ? Number(containerBox.top) || 0 : 0;
    const scrollTop = Number(container.scrollTop) || 0;
    const entries = [];
    const add = (el, imgs) => {
      if (!el || el.hidden === true) return;
      const box = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      const top = box ? (Number(box.top) || 0) - originTop + scrollTop : 0;
      const bottom = box ? (Number(box.bottom) || 0) - originTop + scrollTop : top;
      entries.push({ el, imgs: (imgs || []).filter(Boolean), top, bottom });
    };
    entryIndexOf = new WeakMap();
    for (const entry of dirCards.values()) add(entry.card, entry.images);
    for (const path of visible) {
      const tile = tiles.get(path);
      if (tile) add(tile.figure, [tile.img]);
    }
    windowEntries = entries;
    entryTops = entries.map((item) => item.top);
    for (let index = 0; index < entries.length; index += 1) {
      for (const img of entries[index].imgs) entryIndexOf.set(img, index);
    }
  }

  function firstEntryAtOrAfter(top) {
    let low = 0;
    let high = entryTops.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (entryTops[mid] < top) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** Index range of the entries overlapping [scrollTop - margin, scrollTop + clientHeight + margin]. */
  function bandEntries(margin) {
    const scrollTop = Number(container.scrollTop) || 0;
    const height = Number(container.clientHeight) || 0;
    const startY = scrollTop - margin;
    const endY = scrollTop + height + margin;
    let from = firstEntryAtOrAfter(startY);
    // A grid row is not the unit here: a card can start above the band and still
    // reach into it, so step back while the previous entry overlaps the band.
    while (from > 0 && windowEntries[from - 1].bottom > startY) from -= 1;
    let to = from - 1;
    while (to + 1 < windowEntries.length && windowEntries[to + 1].top <= endY) to += 1;
    return { from, to };
  }

  function handToLoader(entry, onScreen, marked) {
    for (const img of entry.imgs) {
      const path = img.dataset ? img.dataset.path : null;
      if (!path) continue;
      if (onScreen) marked.add(img);
      if (requested.has(img)) {
        // Already queued or in flight: the loader can only re-rank the queue, so
        // this is how a tile scrolled into view overtakes the prefetches.
        loader.prioritize(img, onScreen);
        continue;
      }
      requested.add(img);
      img.addEventListener("load", () => {
        resident.add(img);
        // Loading is what fills the budget. Past the high watermark the batch
        // reclaim runs at once (one layout per batch, not per image); otherwise
        // armIdleReclaim() settles it once the scrolling stops.
        if (resident.size > residentHigh) scheduleReclaim();
      }, { once: true });
      loader.request(img, thumbUrl(path, THUMB_SIZE.GRID), onScreen);
    }
  }

  /**
   * Give a decoded bitmap back: drop the src so the browser can collect it, and
   * forget the tile was ever asked for, so scrolling back re-requests it (the
   * response is an immutable HTTP-cache hit, not a fresh decode of the original).
   *
   * Only a settled bitmap is ever reclaimed. Aborting an in-flight request by
   * removing src fires neither load nor error, and the loader's slot for it would
   * never come back - the same trap that made loading="lazy" dangerous.
   */
  function evictThumbnail(img) {
    resident.delete(img);
    requested.delete(img);
    prioritized.delete(img);
    img.classList.remove("is-loaded", "is-error");
    img.removeAttribute("src");
    img.removeAttribute("srcset");
  }

  /**
   * Keep the decoded-bitmap budget: reclaim from the far end of the layout,
   * farthest first. "Far" is measured from the Viewport band plus the prefetch
   * bands either side of it, because those are the tiles the next scroll will
   * need - inside that zone nothing is ever reclaimed, so eviction can never
   * turn into a request/decode loop for a tile the window is still preparing.
   */
  function reclaimThumbnails(zone, limit) {
    if (resident.size <= limit) return;
    const ranked = [];
    for (const img of resident) {
      const index = entryIndexOf.get(img);
      let distance;
      if (index === undefined) distance = Infinity;
      else if (index < zone.from) distance = zone.from - index;
      else if (index > zone.to) distance = index - zone.to;
      else distance = 0;
      ranked.push({ img, distance });
    }
    ranked.sort((a, b) => b.distance - a.distance);
    let over = resident.size - limit;
    for (const item of ranked) {
      if (over <= 0) break;
      if (item.distance === 0) break; // sorted: everything left is in the zone too
      evictThumbnail(item.img);
      over -= 1;
    }
  }

  function applyWindow() {
    windowFrame = 0;
    if (windowEntries.length === 0) return;
    if (!(Number(container.clientHeight) > 0)) {
      // No layout to measure (a harness DOM, or a container the browser has not
      // laid out yet). Hand every entry over and let the loader's own cap decide
      // the order; a real gallery always has a clientHeight.
      for (const entry of windowEntries) handToLoader(entry, false, new Set());
      prioritized = new Set();
      return;
    }
    const onScreen = bandEntries(0);
    const near = bandEntries(ROOT_MARGIN_PX);
    const marked = new Set();
    for (let index = near.from; index <= near.to; index += 1) {
      handToLoader(windowEntries[index], index >= onScreen.from && index <= onScreen.to, marked);
    }
    // Whatever was on screen a moment ago and is not any more goes back to being
    // a prefetch - a queued tile the user scrolled past must not hold the queue.
    for (const img of prioritized) {
      if (!marked.has(img)) loader.prioritize(img, false);
    }
    prioritized = marked;
    if (resident.size > residentHigh) scheduleReclaim();
    // Whatever is still over budget once the user stops scrolling is reclaimed
    // then: the batch costs one grid layout, which must not land on a scroll frame.
    armIdleReclaim();
  }

  /**
   * Reclaim a batch on the next frame. One layout for the whole batch, at a
   * moment the scroll path has already finished with the frame.
   */
  function scheduleReclaim() {
    if (reclaimFrame) return;
    const run = () => {
      reclaimFrame = 0;
      if (!(Number(container.clientHeight) > 0) || windowEntries.length === 0) return;
      reclaimThumbnails(bandEntries(ROOT_MARGIN_PX), residentBudget);
    };
    reclaimFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : window.setTimeout(run, 0);
  }

  function armIdleReclaim() {
    if (idleReclaim) window.clearTimeout(idleReclaim);
    idleReclaim = window.setTimeout(() => {
      idleReclaim = 0;
      if (resident.size > residentBudget) scheduleReclaim();
    }, THUMB_RECLAIM_IDLE_MS);
  }

  /** Read the layout again on the next frame, then hand the window over. */
  function invalidateWindow() {
    windowDirty = true;
    scheduleWindow();
  }

  function scheduleWindow() {
    if (windowFrame) return;
    const run = () => {
      windowFrame = 0;
      if (windowDirty) measureWindow();
      applyWindow();
    };
    if (typeof requestAnimationFrame === "function") windowFrame = requestAnimationFrame(run);
    else windowFrame = window.setTimeout(run, 0);
  }

  container.addEventListener("scroll", () => scheduleWindow(), { passive: true });

  /**
   * The side panels are draggable, so the column count can change without a
   * scroll: every measured box is stale from that moment on. The watcher is on
   * the container itself, so it survives clearImages().
   */
  function watchResize() {
    if (resizeWatcher || typeof ResizeObserver !== "function") return;
    resizeWatcher = new ResizeObserver(() => invalidateWindow());
    resizeWatcher.observe(container);
  }

  function notify() {
    onSelectionChange({
      count: selected.size,
      paths: Array.from(selected),
      active: activePath,
      visibleCount: visible.length,
      total: items.length,
    });
  }

  function setActive(path, announce) {
    if (activePath === path) return;
    activePath = path;
    for (const [tilePath, tile] of tiles) {
      tile.figure.classList.toggle("is-active", tilePath === path);
    }
    if (announce !== false) onActiveChange(path);
  }

  function paintSelection() {
    for (const [path, tile] of tiles) {
      tile.figure.classList.toggle("is-selected", selected.has(path));
    }
  }

  function indexOfPath(path) {
    return visible.indexOf(path);
  }

  function setCursor(index, scroll) {
    if (visible.length === 0) { cursorIndex = -1; return; }
    cursorIndex = Math.max(0, Math.min(index, visible.length - 1));
    for (const [path, tile] of tiles) {
      tile.figure.classList.toggle("is-cursor", path === visible[cursorIndex]);
    }
    if (scroll) {
      const tile = tiles.get(visible[cursorIndex]);
      // revealRow instead of scrollIntoView: that one also scrolls the ancestors
      // (the page included), while the keyboard cursor only has to be brought
      // into the gallery - "nearest" keeps an already visible tile where it is.
      if (tile) revealRow(container, tile.figure, { align: "nearest" });
    }
  }

  function columns() {
    if (visible.length === 0) return 1;
    const first = tiles.get(visible[0]);
    if (!first) return 1;
    const top = first.figure.offsetTop;
    let count = 0;
    for (const path of visible) {
      const tile = tiles.get(path);
      if (!tile || tile.figure.offsetTop !== top) break;
      count += 1;
    }
    return Math.max(1, count);
  }

  function selectRange(from, to, additive) {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const next = additive ? new Set(selected) : new Set();
    for (let i = lo; i <= hi; i += 1) next.add(visible[i]);
    selected = next;
    paintSelection();
    notify();
  }

  function togglePath(path) {
    if (selected.has(path)) selected.delete(path);
    else selected.add(path);
    paintSelection();
    notify();
  }

  function selectAll() {
    selected = new Set(visible);
    paintSelection();
    notify();
    return selected.size;
  }

  function clearSelection() {
    selected = new Set();
    paintSelection();
    notify();
  }

  function onTileClick(event, path) {
    if (suppressClick) { suppressClick = false; return; }
    container.focus();
    const index = indexOfPath(path);
    setCursor(index, false);
    setActive(path);
    if (event.shiftKey && anchorIndex >= 0) {
      selectRange(anchorIndex, index, event.ctrlKey || event.metaKey);
    } else if (event.ctrlKey || event.metaKey) {
      togglePath(path);
      anchorIndex = index;
    } else {
      selected = new Set([path]);
      anchorIndex = index;
      paintSelection();
      notify();
    }
  }

  container.addEventListener("click", (event) => {
    const figure = event.target.closest(".tile");
    if (!figure || !container.contains(figure)) return;
    onTileClick(event, figure.dataset.path);
  });

  container.addEventListener("dblclick", (event) => {
    const figure = event.target.closest(".tile");
    if (!figure) return;
    event.preventDefault();
    // The visible list travels with the path so the enlarged view can page
    // through exactly what the filter left on screen.
    onOpen(figure.dataset.path, visible.slice());
  });

  container.addEventListener("keydown", (event) => {
    if (visible.length === 0) return;
    const key = event.key;
    if ((event.ctrlKey || event.metaKey) && (key === "a" || key === "A")) {
      selectAll();
      event.preventDefault();
      return;
    }
    // Double-click is the mouse route; a keyboard route has to exist too, or
    // the enlarged view is unreachable without a pointer.
    if (key === "z" || key === "Z") {
      const path = visible[cursorIndex >= 0 ? cursorIndex : 0];
      if (!path) return;
      onOpen(path, visible.slice());
      event.preventDefault();
      return;
    }
    if (key === "Escape") {
      clearSelection();
      return;
    }
    if (key === " " || key === "Spacebar" || key === "Enter") {
      const path = visible[cursorIndex >= 0 ? cursorIndex : 0];
      if (!path) return;
      setActive(path);
      if (key === "Enter") {
        selected = new Set([path]);
        paintSelection();
        notify();
      } else {
        togglePath(path);
      }
      anchorIndex = indexOfPath(path);
      event.preventDefault();
      return;
    }
    let next = cursorIndex >= 0 ? cursorIndex : 0;
    const cols = columns();
    if (key === "ArrowRight") next += 1;
    else if (key === "ArrowLeft") next -= 1;
    else if (key === "ArrowDown") next += cols;
    else if (key === "ArrowUp") next -= cols;
    else if (key === "Home") next = 0;
    else if (key === "End") next = visible.length - 1;
    else return;
    setCursor(next, true);
    const path = visible[cursorIndex];
    if (!path) return;
    setActive(path);
    if (event.shiftKey) {
      const from = anchorIndex >= 0 ? anchorIndex : cursorIndex;
      selectRange(from, cursorIndex, false);
    } else {
      selected = new Set([path]);
      anchorIndex = cursorIndex;
      paintSelection();
      notify();
    }
    event.preventDefault();
  });

  // ---- marquee (rubber band) selection -----------------------------------
  let drag = null;

  function localPoint(event) {
    const rect = centerPanel.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function marqueeRect() {
    const lo = { x: Math.min(drag.start.x, drag.last.x), y: Math.min(drag.start.y, drag.last.y) };
    const hi = { x: Math.max(drag.start.x, drag.last.x), y: Math.max(drag.start.y, drag.last.y) };
    return { left: lo.x, top: lo.y, right: hi.x, bottom: hi.y, width: hi.x - lo.x, height: hi.y - lo.y };
  }

  function hitPaths(rect) {
    const hits = [];
    for (const path of visible) {
      const tile = tiles.get(path);
      if (!tile) continue;
      const box = tile.figure.getBoundingClientRect();
      const base = centerPanel.getBoundingClientRect();
      const left = box.left - base.left;
      const top = box.top - base.top;
      const right = box.right - base.left;
      const bottom = box.bottom - base.top;
      if (right < rect.left || left > rect.right || bottom < rect.top || top > rect.bottom) continue;
      hits.push(path);
    }
    return hits;
  }

  container.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = { start: localPoint(event), last: localPoint(event), additive: event.ctrlKey || event.metaKey, moved: false };
  });

  window.addEventListener("pointermove", (event) => {
    if (!drag) return;
    drag.last = localPoint(event);
    const dist = Math.abs(drag.last.x - drag.start.x) + Math.abs(drag.last.y - drag.start.y);
    if (!drag.moved && dist < MARQUEE_MIN_PX) return;
    drag.moved = true;
    const rect = marqueeRect();
    marqueeEl.hidden = false;
    marqueeEl.style.left = rect.left + "px";
    marqueeEl.style.top = rect.top + "px";
    marqueeEl.style.width = rect.width + "px";
    marqueeEl.style.height = rect.height + "px";
  });

  window.addEventListener("pointerup", (event) => {
    if (!drag) return;
    const wasDrag = drag.moved;
    const additive = drag.additive || event.ctrlKey || event.metaKey;
    const rect = marqueeRect();
    drag = null;
    marqueeEl.hidden = true;
    if (!wasDrag) return;
    suppressClick = true;
    window.setTimeout(() => { suppressClick = false; }, 250);
    const hits = hitPaths(rect);
    selected = additive ? new Set([...selected, ...hits]) : new Set(hits);
    paintSelection();
    notify();
    if (hits.length > 0) {
      const last = hits[hits.length - 1];
      setCursor(indexOfPath(last), false);
      setActive(last);
    }
  });

  // ---- public API --------------------------------------------------------
  function clearImages() {
    loader.reset();
    // The measured boxes describe the level that is being thrown away. A frame
    // that is already queued is harmless: it finds nothing to hand over.
    windowEntries = [];
    entryTops = [];
    entryIndexOf = new WeakMap();
    resident.clear();
    if (idleReclaim) { window.clearTimeout(idleReclaim); idleReclaim = 0; }
    reclaimFrame = 0;
    windowDirty = false;
    for (const tile of tiles.values()) {
      // Drop the src attribute so the decoded bitmap of the previous directory
      // can be collected instead of piling up in the image cache.
      tile.img.removeAttribute("src");
      tile.img.removeAttribute("srcset");
    }
    // Section 4.13: the folder cards own their own bitmaps - drop them too.
    for (const img of dirImgs) {
      img.removeAttribute("src");
      img.removeAttribute("srcset");
    }
    dirImgs = [];
    dirCards.clear();
    dirs = [];
    tiles.clear();
    container.replaceChildren();
  }

  function render() {
    const frag = document.createDocumentFragment();
    for (const dir of dirs) {
      const built = makeDirCard(dir, onOpenDir);
      dirImgs.push(...built.images);
      // The card's previews travel with the card, in layout order: the window
      // hands them over as one unit, so a card is either prepared or not.
      dirCards.set(dir.path, { card: built.card, count: built.count, dir, images: built.images });
      frag.append(built.card);
    }
    items.forEach((item, index) => {
      const tile = makeTile(item, index, onThumbError);
      tile.img.dataset.path = item.path;
      tiles.set(item.path, tile);
      frag.append(tile.figure);
    });
    container.append(frag);
    watchResize();
    // The layout is read on the next frame, not here: the browser has not laid
    // the new grid out yet, and measuring now would force that layout inside the
    // same task that built 10 000 tiles.
    invalidateWindow();
  }

  /**
   * Replace the whole contents. nextDirs is optional: the caller only passes
   * sub directories at a folder-only level (section 4.13), and the gallery
   * renders exactly what it is given.
   */
  function setImages(nextItems, nextDirs) {
    clearImages();
    items = Array.isArray(nextItems) ? nextItems.slice() : [];
    dirs = Array.isArray(nextDirs) ? nextDirs.slice() : [];
    visible = items.map((item) => item.path);
    selected = new Set();
    activePath = null;
    cursorIndex = -1;
    anchorIndex = -1;
    render();
    notify();
    onActiveChange(null);
  }

  function setVisiblePaths(paths) {
    const keep = new Set(paths || []);
    const previousCursor = cursorIndex >= 0 && cursorIndex < visible.length ? visible[cursorIndex] : null;
    visible = items.map((item) => item.path).filter((path) => keep.has(path));
    let pruned = false;
    for (const path of Array.from(selected)) {
      if (!keep.has(path)) { selected.delete(path); pruned = true; }
    }
    for (const [path, tile] of tiles) tile.figure.hidden = !keep.has(path);
    // Hidden tiles are not laid out, so hiding them re-packs the grid: the
    // measured boxes (and the row the visible ones sit in) have moved.
    invalidateWindow();
    if (pruned) paintSelection();
    if (activePath && !keep.has(activePath)) setActive(null);
    // keep the keyboard cursor where it was when the filter is re-applied
    const nextCursor = previousCursor === null ? -1 : visible.indexOf(previousCursor);
    setCursor(nextCursor >= 0 ? nextCursor : (visible.length > 0 ? 0 : -1), false);
    paintSelection();
    notify();
  }

  function setCaptionState(path, state) {
    const tile = tiles.get(path);
    if (!tile) return;
    tile.state = state;
    paintBadge(tile.badge, state);
  }

  /**
   * Navigation scroll (see navscroll.js): bring the card of one sub directory
   * into view and mark it as the folder this navigation came out of.
   *
   * Returns false when this level does not show that folder as a card (an image
   * grid, an empty listing, a card that is not laid out) - the caller then
   * restores the remembered position of the listing instead.
   */
  function revealDir(path) {
    const entry = findDirCard(path);
    if (!entry) return false;
    entry.card.classList.add("is-revealed");
    return revealRow(container, entry.card);
  }

  function findDirCard(path) {
    if (dirCards.has(path)) return dirCards.get(path);
    // The server may write the same directory with a different separator or
    // drive-letter case than the path a navigation came from.
    for (const [key, entry] of dirCards) {
      if (samePath(key, path)) return entry;
    }
    return null;
  }

  /**
   * Re-apply the current locale to every string the gallery paints dynamically.
   * It reads only state the gallery already holds - the caption state carried by
   * each tile and the directories it was last given - so it never issues a
   * request and is safe before any data has been loaded.
   */
  function relabel() {
    for (const tile of tiles.values()) {
      paintBadge(tile.badge, tile.state);
    }
    for (const entry of dirCards.values()) {
      paintDirCard(entry.card, entry.count, entry.dir);
    }
  }

  function selectPaths(paths) {
    selected = new Set(paths || []);
    paintSelection();
    notify();
  }

  return {
    setImages,
    setVisiblePaths,
    setCaptionState,
    relabel,
    selectPaths,
    selectAll,
    clearSelection,
    getSelectedPaths: () => Array.from(selected),
    //: O(1) per-path check for the filter panel's "selection only" layer.
    isSelected: (path) => selected.has(path),
    getActivePath: () => activePath,
    getAllPaths: () => items.map((item) => item.path),
    getVisiblePaths: () => visible.slice(),
    getFolderCount: () => dirs.length,
    revealDir,
    setActive: (path) => setActive(path),
    clearImages,
    focus: () => container.focus(),
  };
}