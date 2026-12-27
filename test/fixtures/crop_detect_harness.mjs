/**
 * Headless behavior harness for the crop dialog's detection flow (web/js/crop.js + detectparams.js).
 *
 * The plain crop harness covers geometry and the confirmation flow with no detector installed.
 * This one drives the detection half against a fake catalog (all three anime models installed)
 * and a fake detect endpoint: the training resolution decides the detection size in full, an
 * explicit re-detect applies its candidate even after a manual edit (and stays undoable), and a
 * resolution changed while the dialog is open is what the next re-detect uses.
 *
 * Usage: node crop_detect_harness.mjs <absolute path to web/>
 */

import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const WEB = process.argv[2];
if (!WEB) throw new Error("usage: node crop_harness.mjs <web dir>");

const moduleUrl = (rel) => pathToFileURL(WEB + "/" + rel).href;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// --- minimal fake DOM ------------------------------------------------------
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
    this.style = {};
    this.textContent = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.title = "";
    this.placeholder = "";
    this.type = "";
    this.id = "";
    this.src = "";
    this.alt = "";
    this.draggable = false;
    this.parentNode = null;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === "object") node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {
    const parent = this.parentNode;
    if (!parent) return;
    parent.children = parent.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  removeEventListener(type, handler) {
    this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== handler);
  }
  fire(type, event) {
    // A real event bubbles up the tree; the dialog relies on that (the wheel over the crop box
    // must reach the stage), so the fake has to model it too.
    const payload = Object.assign(
      { type, target: this, propagationStopped: false, preventDefault() {}, stopPropagation() { this.propagationStopped = true; } },
      event || {},
    );
    for (let node = this; node; node = node.parentNode || null) {
      for (const handler of [...(node.listeners[type] || [])]) handler(payload);
      if (payload.propagationStopped) break;
    }
  }
  focus() { globalThis.document.activeElement = this; }
  blur() { if (globalThis.document.activeElement === this) globalThis.document.activeElement = null; }
  setPointerCapture() {}
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
}

function findOne(node, predicate) {
  const found = findAll(node, predicate);
  return found.length > 0 ? found[0] : null;
}

const documentListeners = {};
globalThis.document = {
  body: new FakeNode("body"),
  documentElement: new FakeNode("html"),
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  addEventListener(type, handler) { (documentListeners[type] ||= []).push(handler); },
  removeEventListener(type, handler) {
    documentListeners[type] = (documentListeners[type] || []).filter((item) => item !== handler);
  },
};
globalThis.window = { setTimeout, clearTimeout };

function pressKey(key, extra) {
  const event = Object.assign(
    { key, target: globalThis.document.body, shiftKey: false, altKey: false, preventDefault() {} },
    extra || {},
  );
  for (const handler of [...(documentListeners.keydown || [])]) handler(event);
}

function liftKey(key, extra) {
  const event = Object.assign(
    { key, target: globalThis.document.body, shiftKey: false, altKey: false, preventDefault() {} },
    extra || {},
  );
  for (const handler of [...(documentListeners.keyup || [])]) handler(event);
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    FakeEventSource.last = this;
  }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  fire(type, data) {
    const payload = { data: JSON.stringify(data) };
    for (const handler of [...(this.listeners[type] || [])]) handler(payload);
  }
  close() { this.closed = true; }
}
FakeEventSource.last = null;
globalThis.EventSource = FakeEventSource;




// ---------------------------------------------------------------------------
// A fake server with all three anime detectors installed
// ---------------------------------------------------------------------------
const calls = [];
const META = {
  "F:/data/1.png": { width: 3000, height: 2000, display_width: 3000, display_height: 2000 },
  "F:/data/2.png": { width: 3000, height: 2000, display_width: 3000, display_height: 2000 },
};
const CATALOG = [
  { id: "anime-face-v1.4-n", title: "Anime face", capability: "face", domain: "anime", installed: true, size_bytes: 12102558 },
  { id: "anime-head-v2.0-n", title: "Anime head", capability: "head", domain: "anime", installed: true, size_bytes: 12104715 },
  { id: "anime-body-v1.1-n", title: "Anime person", capability: "body", domain: "anime", installed: true, size_bytes: 12102560 },
];
//: Boxes in display coordinates of the fake 3000x2000 image.
const BOXES = {
  face: [{ x: 1300, y: 500, width: 380, height: 380, score: 0.9 }],
  head: [{ x: 1270, y: 470, width: 440, height: 470, score: 0.9 }],
  body: [{ x: 1150, y: 420, width: 700, height: 1100, score: 0.9 }],
};
const detectBodies = [];
const ok = (url, payload) => ({ ok: true, status: 200, url, json: async () => payload });

globalThis.fetch = async (url, init) => {
  const target = String(url);
  const initObj = init || {};
  calls.push({ url: target, init: initObj });
  if (target.indexOf("/api/crop/detectors") >= 0) {
    return ok(target, { capabilities: ["face", "head", "body"], models: CATALOG });
  }
  if (target.indexOf("/api/crop/detect") >= 0) {
    const body = JSON.parse(initObj.body || "{}");
    detectBodies.push(body);
    const asked = body.target || { width: 1536, height: 1536 };
    const size = Math.max(64, Math.min(4096, Math.max(asked.width, asked.height)));
    return ok(target, {
      src: body.src, display_width: 3000, display_height: 2000, kinds: body.kinds,
      boxes: BOXES, models: {}, missing: [], size, elapsed_ms: 10,
    });
  }
  if (target.indexOf("/api/images/meta") >= 0) {
    const query = decodeURIComponent(target.split("path=")[1] || "");
    return ok(target, Object.assign({ path: query, mode: "RGB", has_alpha: false }, META[query] || META["F:/data/1.png"]));
  }
  if (target.indexOf("/api/crop/apply") >= 0) {
    const body = JSON.parse(initObj.body || "{}");
    return ok(target, {
      src: body.src, archived: body.src.replace(".png", "_1.png"), format: "png",
      crop: body.crop, crop_requested: body.crop, orig_width: 3000, orig_height: 2000,
      crop_width: body.crop.width, crop_height: body.crop.height,
      output_width: body.crop.width, output_height: body.crop.height, scale: 1.0,
      resampled: false, upscale_skipped: false, copied: false, warnings: [], archived_name: "1",
    });
  }
  return ok(target, {});
};

const settle = async () => { for (let i = 0; i < 20; i += 1) await flush(); };

const crop = await import(moduleUrl("js/crop.js"));
const { createTrainParams } = await import(moduleUrl("js/trainparams.js"));
const { t } = await import(moduleUrl("js/strings.js"));

// detectparams: the framing keys round-trip and a corrupt entry reads as "follow".
{
  const detectParams = await import(moduleUrl("js/detectparams.js"));
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  };
  const initial = detectParams.readDetectSettings(storage);
  assert.equal(initial.frameMode, "area");
  assert.equal(initial.frameWidth, 0, "0 means follow the shared target");
  assert.equal(initial.frameHeight, 0);
  detectParams.writeDetectSettings({ ...initial, frameWidth: 800, frameHeight: 600, frameMode: "model" }, storage);
  const back = detectParams.readDetectSettings(storage);
  assert.equal(back.frameWidth, 800);
  assert.equal(back.frameHeight, 600);
  assert.equal(back.frameMode, "model");
  store.set("kdt.cropDetect", JSON.stringify({ frameWidth: -5, frameHeight: 300, frameMode: "nope" }));
  const bad = detectParams.readDetectSettings(storage);
  assert.equal(bad.frameWidth, 0, "an invalid width reads as follow");
  assert.equal(bad.frameHeight, 0);
  assert.equal(bad.frameMode, "area");
  store.set("kdt.cropDetect", JSON.stringify({ frameWidth: 1e9, frameHeight: 300 }));
  assert.equal(detectParams.readDetectSettings(storage).frameWidth, 0, "an out-of-range number reads as follow");
}

const tabsHost = new FakeNode("nav");
const panelHost = new FakeNode("aside");
const shared = createTrainParams();
const shelf = { start() { return { spec: {}, update() {}, finish() {} }; } };
const scopeControl = { paths: () => ["F:/data/1.png"], subscribe: () => {} };
const panel = crop.createCropPanel({
  tabsHost, panelHost, scope: scopeControl, jobs: shelf, notify: () => {},
  getParams: () => shared, getTaggerParams: () => null, onArchived: () => {},
});
panel.onShow();
await settle();

const switches = findAll(panelHost, (node) => node.type === "checkbox");
assert.equal(switches.length, 3, "the three switches are still the panel's top level");
assert.equal(switches[2].checked, false, "detection stays opt-in");

const sizeLineNode = findOne(panelHost, (node) => node.className === "hint mono" && String(node.textContent || "").indexOf("\u00d7") >= 0);
assert.ok(sizeLineNode, "the panel must show the detection size line");
const sizeLine = () => sizeLineNode.textContent;
const expectSize = (width, height, size) => t("crop.detect.size", { width, height, size });

assert.equal(sizeLine(), expectSize(1536, 1536, 1536), "1536 is the default target resolution");
shared.setResolution(2048, 2048);
assert.equal(sizeLine(), expectSize(2048, 2048, 2048), "a manually set 2048 target must detect at 2048, not 1536");
shared.setResolution(512, 512);
assert.equal(sizeLine(), expectSize(512, 512, 512), "a small target is followed down as well");
shared.setResolution(8192, 8192);
assert.equal(sizeLine(), expectSize(8192, 8192, 4096), "only a nonsense size is held at the sanity ceiling");
shared.setResolution(32, 32);
assert.equal(sizeLine(), expectSize(32, 32, 64), "and at the sanity floor");
shared.setResolution(1024, 1024);
assert.equal(sizeLine(), expectSize(1024, 1024, 1024));

// Turn detection on, then start the run: the automatic run for the first image uses the target.
switches[2].checked = true;
switches[2].fire("change");
await settle();
await panel.start();
await settle();

const activeDialog = () => findOne(globalThis.document.body, (node) => String(node.className || "").indexOf("crop-backdrop") >= 0);
const fieldsNow = () => findAll(activeDialog(), (node) => node.tagName === "INPUT" && node.type === "number");
const rectNow = () => fieldsNow().map((field) => Number(field.value));
const stripNow = () => findOne(activeDialog(), (node) => node.className === "crop-candidates");
const runTileNow = () => findOne(stripNow(), (node) => node.className === "crop-candidate-run");
const tilesNow = () => findAll(stripNow(), (node) => String(node.className || "").split(" ").indexOf("crop-candidate") >= 0);
const activeTile = () => findOne(stripNow(), (node) => node.classList.contains("is-active"));
const area = (rect) => rect[2] * rect[3];
const closeTo = (value, target) => Math.abs(value - target) / target < 0.01;

assert.ok(activeDialog(), "start must open the dialog");
assert.equal(detectBodies.length, 1, "the automatic run fired once");
assert.deepEqual(detectBodies[0].target, { width: 1024, height: 1024 }, "the request carries the target resolution");
assert.deepEqual(detectBodies[0].kinds, ["face", "head", "body"]);
assert.deepEqual(tilesNow().map((node) => node.dataset.preset), ["bust", "half"], "the chosen presets become the strip");
assert.equal(activeTile().dataset.preset, "bust", "the first candidate is applied to the box");
const bustRect = rectNow();
assert.ok(closeTo(area(bustRect), 1024 * 1024), "the candidate is normalized to the target area");

// A manual edit marks the image touched. An EXPLICIT re-detect must still apply its answer.
fieldsNow()[2].value = "800";
fieldsNow()[2].fire("change");
const manualRect = rectNow();
assert.equal(manualRect[2], 800);
assert.notDeepEqual(manualRect, bustRect);
runTileNow().fire("click");
await settle();
assert.equal(detectBodies.length, 2, "the re-detect tile must send a second request");
assert.deepEqual(detectBodies[1].target, { width: 1024, height: 1024 });
assert.deepEqual(rectNow(), bustRect, "an explicit re-detect applies its candidate even after a manual edit");
assert.equal(activeTile().dataset.preset, "bust");

// ... and it is an ordinary box change: Ctrl+Z puts the manual rectangle back.
pressKey("z", { ctrlKey: true });
assert.deepEqual(rectNow(), manualRect, "undo must restore the box the user had before the re-detect");

// Picking another preset, then editing and re-detecting keeps that preset if it is still offered.
const halfTile = tilesNow().filter((node) => node.dataset.preset === "half")[0];
halfTile.fire("click");
const halfRect = rectNow();
assert.notDeepEqual(halfRect, bustRect);
assert.equal(activeTile().dataset.preset, "half");
fieldsNow()[1].value = "10";
fieldsNow()[1].fire("change");
const manual2 = rectNow();
assert.notDeepEqual(manual2, halfRect);
runTileNow().fire("click");
await settle();
assert.equal(detectBodies.length, 3);
assert.deepEqual(rectNow(), halfRect, "a re-detect keeps the active preset's fresh candidate");
assert.equal(activeTile().dataset.preset, "half");

// A resolution changed while the dialog is open is what the NEXT re-detect uses.
shared.setResolution(900, 700);
assert.equal(sizeLine(), expectSize(900, 700, 900));
runTileNow().fire("click");
await settle();
assert.equal(detectBodies.length, 4);
assert.deepEqual(detectBodies[3].target, { width: 900, height: 700 }, "the re-detect reads the store again");
assert.ok(closeTo(area(rectNow()), 900 * 700), "the fresh candidate follows the new target area");

// Closing and reopening at a new resolution sends that resolution again.
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null, "Esc closes the dialog");
shared.setResolution(1024, 1024);
await panel.start();
await settle();
assert.ok(activeDialog());
assert.deepEqual(detectBodies[detectBodies.length - 1].target, { width: 1024, height: 1024 });
assert.ok(closeTo(area(rectNow()), 1024 * 1024));
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// ---------------------------------------------------------------------------
// 3. a missing model is a state of the preset, not a lock on the chip
// ---------------------------------------------------------------------------
CATALOG[2].installed = false;      // the body model disappears: half/full can no longer be served
panel.relabel();
const chipNow = (id) => findAll(panelHost, (node) => node.dataset && node.dataset.preset === id)[0];
const isOn = (chip) => String(chip.className).split(" ").indexOf("is-on") >= 0;
const isMissing = (chip) => String(chip.className).split(" ").indexOf("is-missing") >= 0;

assert.equal(isOn(chipNow("half")), true, "half is one of the remembered defaults");
assert.equal(isMissing(chipNow("half")), true, "and it is now marked as needing its model");
assert.equal(chipNow("half").disabled, false, "a chosen preset with a missing model must stay toggleable");
assert.equal(chipNow("full").disabled, false, "an unchosen preset with a missing model must be selectable");
assert.equal(isMissing(chipNow("full")), true);
assert.equal(isMissing(chipNow("bust")), false, "the face/head models still serve bust");

// chosen + missing -> click deselects (the state the old disabled flag locked)
chipNow("half").fire("click");
assert.equal(isOn(chipNow("half")), false, "clicking a chosen preset without its model must deselect it");
assert.equal(isMissing(chipNow("half")), true, "the missing-model mark describes the chip, not the choice");

// not chosen + missing -> click selects (the intent is kept)
chipNow("full").fire("click");
assert.equal(isOn(chipNow("full")), true, "a preset without its model can be chosen");
assert.equal(isMissing(chipNow("full")), true);

// chosen + missing is remembered but cannot produce a candidate: leave only full chosen.
chipNow("bust").fire("click");
assert.equal(isOn(chipNow("bust")), false);
const beforeBlocked = detectBodies.length;
await panel.start();
await settle();
assert.ok(activeDialog(), "the dialog still opens: the crop tool works without detection");
assert.equal(detectBodies.length, beforeBlocked, "no request when every chosen preset lacks its model");
assert.equal(runTileNow().disabled, true, "the run tile is the gate: no serviceable chosen preset -> disabled");
assert.ok(findOne(stripNow(), (node) => node.textContent === t("crop.detect.presetsNeedModel")), "the strip says why the run tile is off");
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// Add one serviceable preset: the run starts, and only the serviceable chosen preset is composed.
chipNow("bust").fire("click");
assert.equal(isOn(chipNow("bust")), true);
await panel.start();
await settle();
assert.equal(detectBodies.length, beforeBlocked + 1);
assert.deepEqual(detectBodies[detectBodies.length - 1].kinds, ["face", "head"], "the body model is absent, so body is not asked for");
assert.deepEqual(tilesNow().map((node) => node.dataset.preset), ["bust"], "the chosen-but-unservable full preset yields no candidate");
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// Installing the body model (a completed download re-reads the catalog) makes the waiting preset usable.
CATALOG[2].installed = true;
panel.relabel();
await panel.start();
await settle();
assert.deepEqual(tilesNow().map((node) => node.dataset.preset), ["bust", "full"], "chosen full starts yielding once its model exists");
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// No preset chosen -> the strip says so instead of pretending there is nothing to detect.
chipNow("bust").fire("click");
chipNow("full").fire("click");
assert.equal(isOn(chipNow("bust")) || isOn(chipNow("full")), false);
const beforeNone = detectBodies.length;
await panel.start();
await settle();
assert.equal(detectBodies.length, beforeNone, "no chosen preset -> no request");
assert.equal(runTileNow().disabled, true);
assert.ok(findOne(stripNow(), (node) => node.textContent === t("crop.detect.noPresets")), "the strip says no preset is chosen");
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// No model installed at all -> the strip points at the model path.
CATALOG[0].installed = false;
CATALOG[1].installed = false;
CATALOG[2].installed = false;
panel.relabel();
chipNow("bust").fire("click");
assert.equal(isOn(chipNow("bust")), true);
assert.equal(isMissing(chipNow("bust")), true);
const beforeNoModel = detectBodies.length;
await panel.start();
await settle();
assert.equal(detectBodies.length, beforeNoModel, "no request without any installed detector");
assert.equal(runTileNow().disabled, true);
assert.ok(findOne(stripNow(), (node) => node.textContent === t("crop.detect.noModels", { path: "models/<id>/model.onnx" })), "the strip says no detector model is installed");
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);

// ---------------------------------------------------------------------------
// 4. framing resolution lives IN the crop dialog; two framing modes
// ---------------------------------------------------------------------------
for (const model of CATALOG) model.installed = true;
panel.relabel();
assert.equal(isOn(chipNow("bust")), true, "setup: bust chosen after the chip section");

const dialogNow = () => activeDialog();
const frameWNow = () => findOne(dialogNow(), (node) => String(node.className).indexOf("crop-frame-w") >= 0);
const frameHNow = () => findOne(dialogNow(), (node) => String(node.className).indexOf("crop-frame-h") >= 0);
const frameFollowNow = () => findOne(dialogNow(), (node) => String(node.className).indexOf("crop-frame-follow") >= 0);
const frameModeNow = () => findOne(dialogNow(), (node) => node.className === "crop-frame-mode");
const settingsRowNow = () => findOne(dialogNow(), (node) => String(node.className).indexOf("crop-detect-settings") >= 0);
const readoutNow = () => findAll(dialogNow(), (node) => node.className === "hint mono").map((node) => node.textContent).join(" | ");

// The framing controls belong to the dialog; the side panel got no extra rows.
assert.equal(findAll(panelHost, (node) => String(node.className).indexOf("crop-detect-frame") >= 0 || node.className === "crop-detect-frame-mode").length, 0,
  "the framing controls are not in the outer detection panel any more");

let framesBefore = detectBodies.length;
await panel.start();
await settle();
assert.ok(activeDialog());
assert.equal(detectBodies.length, framesBefore + 1, "opening the dialog runs the initial detection");
assert.deepEqual(detectBodies[framesBefore].target, { width: 1024, height: 1024 }, "default: the framing resolution follows the shared target");
assert.equal(Number(frameWNow().value), 1024, "the dialog shows the framing resolution");
assert.equal(Number(frameHNow().value), 1024);
assert.equal(frameFollowNow().disabled, true, "follow is the initial state");
assert.equal(settingsRowNow().hidden, false);

// enter an own framing resolution in the dialog: the shared target is not written.
frameWNow().value = "768";
frameWNow().fire("change");
await settle();
assert.equal(Number(frameHNow().value), 1024, "the other field is not touched by a width edit");
frameHNow().value = "768";
frameHNow().fire("change");
await settle();
assert.deepEqual(shared.resolution(), [1024, 1024], "a framing resolution is detection-owned: the shared target is unchanged");
const areaRect = rectNow();
assert.ok(closeTo(area(areaRect), 768 * 768), "area mode: the candidate area equals the framing resolution area");
assert.ok(Math.abs(areaRect[2] / areaRect[3] - 0.75) < 0.01, "the dialog ratio still constrains the candidate");
assert.ok(readoutNow().indexOf("768\u00d7768") >= 0, "the readout says the output scales to the framing resolution");
assert.deepEqual(detectBodies[detectBodies.length - 1].target, { width: 768, height: 768 }, "the detect request asks for the framing resolution");

shared.setResolution(2048, 2048);
await settle();
assert.equal(Number(frameWNow().value), 768, "an own framing resolution is not replaced by the shared target");
assert.equal(detectBodies[detectBodies.length - 1].target.width, 768, "and the detect target does not move with it");
shared.setResolution(1024, 1024);
await settle();

// model mode: the model's natural box is kept; confirming scales it to the framing resolution.
frameModeNow().value = "model";
frameModeNow().fire("change");
await settle();
const naturalRect = rectNow();
assert.ok(!closeTo(area(naturalRect), 768 * 768), "model mode keeps the model's box instead of the framing area");
assert.ok(closeTo(area(naturalRect), 0.42 * 1100 * 0.42 * 1100 * 0.75), "the model's bust box is un-normalised");
assert.deepEqual(shared.resolution(), [1024, 1024], "switching the framing mode never writes the shared target");
assert.ok(readoutNow().indexOf("768\u00d7768") >= 0, "the readout still says the output scales to the framing resolution");

const appliesBefore = calls.filter((item) => item.url.indexOf("/api/crop/apply") >= 0).length;
findOne(activeDialog(), (node) => node.className === "btn btn-primary").fire("click");
await settle();
const applies = calls.filter((item) => item.url.indexOf("/api/crop/apply") >= 0);
assert.equal(applies.length, appliesBefore + 1, "confirm sends the crop request");
const applied = JSON.parse(applies[applies.length - 1].init.body || "{}");
assert.equal(applied.scale.target_width, 768, "model mode scales the crop to the framing resolution (width)");
assert.equal(applied.scale.target_height, 768, "model mode scales the crop to the framing resolution (height)");
assert.equal(applied.crop.width, naturalRect[2], "the confirmed crop is the natural model box");
assert.equal(activeDialog(), null, "one image: confirm ends the run");
assert.equal(sizeLine(), expectSize(768, 768, 768), "after the dialog closes the panel's size line shows the framing resolution");

// the dialog remembers the framing resolution; mode back to area; then follow the shared target again.
await panel.start();
await settle();
assert.equal(Number(frameWNow().value), 768, "the dialog remembers the framing resolution");
frameModeNow().value = "area";
frameModeNow().fire("change");
await settle();
assert.ok(closeTo(area(rectNow()), 768 * 768), "area mode again: the candidate area is the framing resolution's area");
frameFollowNow().fire("click");
await settle();
assert.equal(Number(frameWNow().value), 1024, "follow restores the shared target's numbers");
assert.equal(frameFollowNow().disabled, true);
assert.deepEqual(detectBodies[detectBodies.length - 1].target, { width: 1024, height: 1024 });
assert.ok(closeTo(area(rectNow()), 1024 * 1024));
pressKey("Escape");
await settle();
assert.equal(activeDialog(), null);
assert.equal(sizeLine(), expectSize(1024, 1024, 1024));

// with auto framing off the dialog carries no framing controls at all.
switches[2].checked = false;
switches[2].fire("change");
await panel.start();
await settle();
assert.ok(activeDialog());
assert.equal(settingsRowNow().hidden, true, "with auto framing off the dialog shows no framing controls");
pressKey("Escape");
await settle();
switches[2].checked = true;
switches[2].fire("change");

console.log("crop detect harness: all assertions passed");
