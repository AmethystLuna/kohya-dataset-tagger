/**
 * Headless behaviour harness for the gallery's loading window (gallery.js).
 *
 * Two claims, and both are things the user feels rather than sees in a diff:
 *
 * 1. WHICH tiles reach the bounded queue. The queue is small
 *    (THUMB_CONCURRENCY) while one level can hold thousands of tiles, so the
 *    module reads the layout once per layout change and picks the tiles near
 *    the viewport with a binary search on the scroll position. A level of 2000
 *    images must therefore never hand 2000 thumbnails to the loader - the
 *    per-tile IntersectionObservers it replaced did exactly that, and made every
 *    scroll frame cost more the bigger the folder was (2026-11-08: p95 83 ms per
 *    frame at 10 000 tiles with the observers, 33 ms with the window).
 * 2. THE ORDER the queue drains in. A tile scrolled into view has to overtake
 *    the prefetches queued for the first screen, and a tile scrolled back out
 *    has to fall behind them again; only running the real module shows that the
 *    window keeps telling the loader which tiles are on screen.
 * 3. WHAT STAYS IN MEMORY. A decoded thumbnail is ~250-400 KB, so the gallery
 *    keeps a budget of them between two watermarks and reclaims from the far end
 *    of the layout, in batches, once scrolling stops (reclaiming one bitmap costs
 *    a grid layout, so it must not happen on the scroll path). The zone the
 *    window is preparing (viewport + the bands either side) is never reclaimed,
 *    and a reclaimed tile reloads when it is scrolled back to.
 *
 * The DOM is a fake with a real geometry model: one column, one ROW px per grid
 * item, a VIEW px tall scroll box, and container.scrollTop driven exactly the
 * way the browser drives it. The window's frame is a setTimeout(0) tick.
 *
 * Usage: node gallery_scroll_harness.mjs <absolute path to web/>
 */
import { pathToFileURL } from "node:url";

const WEB = process.argv[2];
if (!WEB) throw new Error("usage: node gallery_scroll_harness.mjs <web dir>");

function assert(condition, message) {
  if (!condition) throw new Error("gallery scroll harness: " + message);
}

class FakeClassList {
  constructor() { this.items = new Set(); }
  add(name) { this.items.add(name); }
  remove(name) { this.items.delete(name); }
  contains(name) { return this.items.has(name); }
  toggle(name, on) { if (on) this.items.add(name); else this.items.delete(name); }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.classList = new FakeClassList();
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.textContent = "";
    this.className = "";
    this.hidden = false;
    this.parentNode = null;
    this.value = "";
    this.clientHeight = 0;
    this.scrollTop = 0;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === "object") node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "src" || name === "srcset") this[name] = "";
  }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  removeEventListener() {}
  fire(type, event) {
    for (const handler of [...(this.listeners[type] || [])]) handler(event || { preventDefault() {} });
  }
  closest() { return null; }
  focus() {}
  scrollIntoView() {}
}

function find(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) find(child, predicate, out);
  return out;
}

const hasClass = (node, name) =>
  (node.classList && node.classList.contains(name)) ||
  String(node.className || "").split(/\s+/).includes(name);
const byClass = (root, name) => find(root, (node) => hasClass(node, name));

globalThis.document = {
  body: new FakeNode("body"),
  createElement: (tag) => new FakeNode(tag),
  createDocumentFragment: () => new FakeNode("fragment"),
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };

//: Every fake scroll box registers its geometry here, so a node can be asked for
//: its box by walking up to the level it belongs to.
const LEVEL_MARK = Symbol("level");

FakeNode.prototype.getBoundingClientRect = function () {
  let node = this;
  while (node) {
    const level = node[LEVEL_MARK];
    if (level) return level.rectOf(this);
    node = node.parentNode;
  }
  return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
};

const ROW = 200;
const VIEW = 600;
//: The module's own prefetch margin (ROOT_MARGIN_PX); the harness states the
//: window it expects from the geometry instead of reading the module's constant.
const MARGIN = 400;

/** One gallery level (a container + its own geometry), driven like a browser. */
function makeLevel(config) {
  const settings = config || {};
  const host = new FakeNode("div");
  const marquee = new FakeNode("div");
  marquee.hidden = true;
  host.clientHeight = VIEW;
  let offset = 0;
  Object.defineProperty(host, "scrollTop", {
    get() { return offset; },
    set(value) {
      offset = value;
      host.fire("scroll", {});
    },
  });
  const items = () => find(host, (node) => hasClass(node, "tile") || hasClass(node, "dir-card"));
  host[LEVEL_MARK] = {
    rectOf(node) {
      if (node === host) {
        return { top: 0, left: 0, right: 800, bottom: VIEW, width: 800, height: VIEW };
      }
      const index = items().indexOf(node);
      const top = (index < 0 ? 0 : index * ROW) - host.scrollTop;
      return { top, left: 0, right: 800, bottom: top + ROW, width: 800, height: ROW };
    },
  };
  const gallery = galleryMod.createGallery({
    container: host,
    centerPanel: new FakeNode("section"),
    marquee,
    thumbConcurrency: settings.thumbConcurrency,
    thumbResidentBudget: settings.thumbResidentBudget,
  });
  return { host, gallery, items };
}

const galleryMod = await import(pathToFileURL(WEB + "/js/gallery.js").href);

/** One frame of the window's scheduler (it falls back to setTimeout without rAF). */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Wait for the idle reclaim (250 ms after the last scroll in the module) and the
 * frame it runs in: the budget settles once the gallery is still, which is the
 * whole point of batching it off the scroll path.
 */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 350));
  await tick();
};

/** The indices the window should hold at scrollTop: [scrollTop - MARGIN, scrollTop + VIEW + MARGIN]. */
function expectedWindow(scrollTop, count) {
  const top = scrollTop - MARGIN;
  const bottom = scrollTop + VIEW + MARGIN;
  const indices = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * ROW;
    if (start <= bottom && start + ROW > top) indices.push(index);
  }
  return indices;
}

const handedOver = (imgs) => imgs
  .map((img, index) => (img.classList.contains("is-loading") || img.classList.contains("is-loaded") || img.src ? index : -1))
  .filter((index) => index >= 0);

// ---- 1. a big level must not queue the whole level ----------------------
// This is the regression the round is about: one observer per tile watched (and
// later queued) every tile in the folder. 2000 tiles, a 600px viewport: the
// window holds tiles 0..5, so nothing past them may reach the loader.
const MANY = 2000;
const manyLevel = makeLevel({ thumbConcurrency: 2 });
const manyItems = Array.from({ length: MANY }, (_, n) => ({
  name: n + ".jpeg",
  path: "/data/1_post/" + n + ".jpeg",
}));
manyLevel.gallery.setImages(manyItems, []);
await tick();
const manyImgs = byClass(manyLevel.host, "tile-img");
assert(manyImgs.length === MANY, "expected " + MANY + " tiles, got " + manyImgs.length);

const windowAtTop = expectedWindow(0, MANY);
assert(windowAtTop.length === 6, "the harness geometry should put 6 tiles in the window, computed " + windowAtTop.length);
const handedAtTop = handedOver(manyImgs);
assert(handedAtTop.length <= 2, "the concurrency cap must hold at the start, " + handedAtTop.length + " handed over");
assert(
  handedAtTop.every((index) => windowAtTop.includes(index)),
  "tiles outside the window were handed to the loader: " + JSON.stringify(handedAtTop),
);
assert(
  manyImgs.slice(10).every((img) => !img.src),
  "a tile far outside the window was requested: the whole level is being queued again",
);
assert(
  manyImgs.every((img) => !img.loading),
  'a gallery thumbnail still carries loading="lazy": a lazy image that is hidden before its bitmap arrives never fires load or error, and its loader slot is never returned',
);

// Draining the queue must not reach past the window either: a handover that
// queued the whole level is invisible while the slots are full, and becomes six
// requests for tiles nobody is looking at as soon as they free up.
const everStarted = new Set(handedAtTop);
for (let round = 0; round < 20; round += 1) {
  const started = manyImgs
    .map((img, index) => (img.src && !img.classList.contains("is-loaded") ? index : -1))
    .filter((index) => index >= 0);
  if (started.length === 0) break;
  for (const index of started) manyImgs[index].fire("load");
  for (const index of handedOver(manyImgs)) everStarted.add(index);
}
assert(
  [...everStarted].every((index) => windowAtTop.includes(index)),
  "tiles outside the window were queued and started once slots freed up: " + JSON.stringify([...everStarted]),
);

manyLevel.host.scrollTop = 1000;
await tick();
// Free the two slots the first screen was holding, so the window's next handover
// is visible: without a load the queue simply stays full.
for (const img of manyImgs.slice(0, 2)) img.fire("load");
const handedDeep = handedOver(manyImgs);
assert(
  handedDeep.length <= 20,
  "scrolling must not hand over the whole level: " + handedDeep.length + " of " + MANY,
);
const windowDeep = expectedWindow(1000, MANY);
assert(
  handedDeep.some((index) => windowDeep.includes(index)),
  "after scrolling, no tile inside the window reached the loader: " + JSON.stringify(handedDeep),
);

// ---- 2. the order: what is on screen is served before the prefetches ----
// Ten tiles, two slots. The window queues 0..5 (0..3 on screen, 4..5 prefetch).
const ITEMS_10 = Array.from({ length: 10 }, (_, n) => ({ name: n + ".jpeg", path: "/data/1_post/" + n + ".jpeg" }));
const orderLevel = makeLevel({ thumbConcurrency: 2 });
orderLevel.gallery.setImages(ITEMS_10, []);
await tick();
const orderImgs = byClass(orderLevel.host, "tile-img");
assert(orderImgs[0].src && orderImgs[1].src, "the first on-screen tiles must start loading");
assert(!orderImgs[2].src, "off-screen tiles must wait while the concurrency is full");
assert(!orderImgs[6].src, "a tile outside the prefetch window must not be queued at all");

// The first screen finishes: the freed slots go to the next on-screen tiles.
orderImgs[0].fire("load");
orderImgs[1].fire("load");
assert(orderImgs[2].src && orderImgs[3].src, "the slots freed by the first screen must be used");

// The user scrolls down three rows: tiles 6..9 are on screen now, 4..5 were
// queued as prefetches before the scroll and have not started yet.
orderLevel.host.scrollTop = 1200;
await tick();
orderImgs[2].fire("load");
orderImgs[3].fire("load");
assert(
  orderImgs[6].src && orderImgs[7].src,
  "after scrolling, the tiles in view must be served before the first screen's prefetches",
);
assert(!orderImgs[4].src && !orderImgs[5].src, "an earlier prefetch must not start while an on-screen tile is waiting");

// Scrolling back demotes them again: 8..9 were on screen a moment ago, 4..5 were
// only ever prefetches, and the queue must now serve the earlier prefetches.
orderLevel.host.scrollTop = 0;
await tick();
orderImgs[6].fire("load");
orderImgs[7].fire("load");
assert(
  orderImgs[4].src && orderImgs[5].src,
  "a tile that scrolled back out of view must lose its priority again",
);
assert(!orderImgs[8].src, "a tile left over from the previous window must not jump the queue");

// ---- 3. a folder level: the nine-grid previews follow the same rules -----
const DIRS = Array.from({ length: 30 }, (_, n) => ({
  name: "d" + n,
  path: "/data/d" + n,
  image_count: 40,
  preview_images: Array.from({ length: 9 }, (_, k) => "/data/d" + n + "/" + k + ".jpeg"),
}));
const dirLevel = makeLevel({ thumbConcurrency: 2 });
dirLevel.gallery.setImages([], DIRS);
await tick();
const dirImgs = byClass(dirLevel.host, "dir-thumb");
assert(dirImgs.length === DIRS.length * 9, "expected 9 previews per folder card, got " + dirImgs.length);
const cardWindow = expectedWindow(0, DIRS.length);
assert(
  dirImgs.slice(cardWindow.length * 9).every((img) => !img.src),
  "a folder card outside the window had its previews requested",
);
assert(dirImgs[0].src && dirImgs[1].src, "the first folder card's previews must start loading");
assert(!dirImgs[9].src, "the next card's previews must wait while the concurrency is full");

// Scroll to card 20: its previews are on screen, the first card's are not.
dirLevel.host.scrollTop = 20 * ROW;
await tick();
dirImgs[0].fire("load");
dirImgs[1].fire("load");
const cardTwenty = 20 * 9;
assert(
  dirImgs[cardTwenty].src && dirImgs[cardTwenty + 1].src,
  "a folder card scrolled onto must be served before the first card's earlier previews",
);
assert(!dirImgs[2].src, "an earlier folder preview must not start while the visible card is waiting");

// ---- 4. the decoded-bitmap budget -------------------------------------
// A thumbnail costs ~250-400 KB decoded. Without a ceiling the gallery kept
// every tile it had ever scrolled past; scrolling a 10 000 image listing piled up
// thousands of bitmaps. 2000 tiles here: scroll window by window, finish the
// loads, and the resident set must stay under the high watermark while scrolling
// and settle at the low one once the scrolling stops.
const BUDGET = galleryMod.THUMB_RESIDENT_BUDGET;
const BUDGET_HIGH = galleryMod.THUMB_RESIDENT_HIGH;
assert(
  typeof BUDGET === "number" && BUDGET >= 60 && BUDGET <= 1000,
  "the resident budget must be a sane ceiling, got " + BUDGET,
);
assert(
  typeof BUDGET_HIGH === "number" && BUDGET_HIGH > BUDGET && BUDGET_HIGH <= 2 * BUDGET,
  "the high watermark must sit between one and two budgets above the low one, got " + BUDGET_HIGH,
);

const budgetLevel = makeLevel({ thumbConcurrency: 6 });
budgetLevel.gallery.setImages(manyItems, []);
await tick();
const budgetImgs = byClass(budgetLevel.host, "tile-img");
const ROWS_PER_STEP = 6;
// One window per step, six loads each: enough steps to pass the high watermark
// (and the two windows that follow it), so both reclaim paths are exercised.
const BUDGET_STEPS = Math.ceil((BUDGET_HIGH + 2 * ROWS_PER_STEP) / ROWS_PER_STEP);
let maxResident = 0;
for (let step = 0; step < BUDGET_STEPS; step += 1) {
  budgetLevel.host.scrollTop = (step + 1) * ROWS_PER_STEP * ROW;
  await tick();
  for (const img of budgetImgs) {
    if (img.src && !img.classList.contains("is-loaded")) img.fire("load");
  }
  maxResident = Math.max(maxResident, budgetImgs.filter((img) => img.src).length);
}
assert(
  budgetImgs.some((img) => img.src),
  "the run never loaded a thumbnail, so the ceiling was never exercised",
);
assert(
  maxResident <= BUDGET_HIGH + 6,
  "the hard ceiling was exceeded while scrolling: " + maxResident + " decoded thumbnails (high watermark " + BUDGET_HIGH + ")",
);
// Batching, not thrift: reclaiming one bitmap costs a grid layout, so it is
// deliberately allowed to sit between the watermarks during a scroll instead of
// being reclaimed image by image on the scroll path.
assert(
  maxResident >= BUDGET_HIGH - 6,
  "reclaim ran before the high watermark, so it is sitting on the scroll path: max " + maxResident,
);

// Scrolling stops: one batch reclaim, down to the low watermark.
await settle();
const settled = budgetImgs.filter((img) => img.src).length;
assert(
  settled <= BUDGET,
  "an idle gallery must settle at the low watermark, it kept " + settled + " (budget " + BUDGET + ")",
);
assert(settled > 0, "the idle reclaim emptied the gallery");
assert(!budgetImgs[0].src, "a tile scrolled far past must be reclaimed");
assert(!budgetImgs[0].classList.contains("is-loaded"), "a reclaimed tile must not still look loaded");

// ...and scrolling back re-requests it (an immutable HTTP-cache hit, not a decode).
budgetLevel.host.scrollTop = 0;
await tick();
assert(budgetImgs[0].src, "a reclaimed tile must be requested again when it scrolls back into the window");

// ---- 5. the zone the window is preparing is never reclaimed -----------
// A budget smaller than one window: the tiles the loader is about to need must
// survive anyway, or eviction would fight the loader (request -> decode -> evict).
const tinyLevel = makeLevel({ thumbConcurrency: 6, thumbResidentBudget: 2 });
tinyLevel.gallery.setImages(ITEMS_10, []);
await tick();
const tinyImgs = byClass(tinyLevel.host, "tile-img");
for (const img of tinyImgs) if (img.src) img.fire("load");
await settle();
const windowTiles = expectedWindow(0, ITEMS_10.length);
assert(
  windowTiles.every((index) => tinyImgs[index].src),
  "the tiles in the loading window were reclaimed (budget 2, window " + windowTiles.length + "): " + JSON.stringify(windowTiles),
);
assert(
  tinyImgs.filter((img) => img.src).length > 2,
  "the budget must yield to the window instead of blanking it",
);

// Outside the zone the ceiling still holds, farthest first. Scrolling six rows on
// (scrollTop 1200) puts the window over tiles 4..10; tiles 0..3 are left behind
// and are reclaimed nearest-to-the-window last, while 4..5 stay decoded.
tinyLevel.host.scrollTop = 1200;
await settle();
const tinyZone = expectedWindow(1200, ITEMS_10.length);
assert(
  tinyZone.includes(4) && tinyZone.includes(5),
  "the harness geometry changed: the window should hold tiles 4..10, it holds " + JSON.stringify(tinyZone),
);
assert(
  tinyImgs[4].src && tinyImgs[5].src,
  "the tiles still in the loading window must survive the reclaim",
);
assert(
  !tinyImgs[0].src && !tinyImgs[1].src && !tinyImgs[2].src && !tinyImgs[3].src,
  "tiles left behind must be reclaimed (farthest first), got src on " + JSON.stringify(handedOver(tinyImgs)),
);
assert(
  tinyImgs.filter((img) => img.classList.contains("is-loaded")).length === 2,
  "only the budget's worth of bitmaps may stay decoded, got " + tinyImgs.filter((img) => img.classList.contains("is-loaded")).length,
);

console.log("gallery scroll harness OK " + JSON.stringify({
  tiles: MANY,
  window: windowAtTop.length,
  cards: DIRS.length,
  budget: BUDGET,
}));