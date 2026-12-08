#!/usr/bin/env node
/**
 * Measure the gallery's thumbnail stream in real (headless) Chrome - no backend, no dataset.
 *
 * Why this tool exists
 * --------------------
 * 2026-11-08: "with 'include subdirectories' ticked, a large folder stalls the streaming load".
 * Two separate costs were behind it, and the first probe blamed only one of them; the numbers that
 * settled it (450 ms -> 83 ms -> 33 ms per frame at 10 000 tiles) live in the documentation, so they
 * have to be re-runnable. This is that probe, committed.
 *
 * What it measures
 * ----------------
 *   node tools/measure_gallery_loading.mjs                 # 10 000 tiles, 40 scroll steps
 *   node tools/measure_gallery_loading.mjs --tiles 2000
 *   node tools/measure_gallery_loading.mjs --steps 0        # only the first screen
 *   node tools/measure_gallery_loading.mjs --chrome <path> --web <dir> --out run.json
 *
 * It serves the real web/ tree plus a **canned /api/***: one recursive listing of --tiles synthetic
 * images (20 subdirectories) and real 40x40 PNG thumbnails, then drives the real `#recursive-toggle`
 * and scrolls `#gallery` in 500px steps, sampling requestAnimationFrame deltas every 120 ms. The JSON
 * on stdout carries the frame distribution per scroll step, how many thumbnails were served, and the
 * geometry of the first tile.
 *
 * What the numbers mean
 * ---------------------
 * p95 frame time is the thing the user feels as "stuck": an idle page sits at ~17 ms (60 fps). The
 * absolute values are pessimistic (headless, --disable-gpu); compare two runs on the same machine, not
 * against a browser in front of a person.
 *
 * `decoded.maxDuringScroll` / `decoded.atEnd` are the decoded thumbnails the page still holds: the
 * gallery keeps a watermark budget (gallery.js THUMB_RESIDENT_BUDGET = 160 settled, THUMB_RESIDENT_HIGH
 * = 280 while scrolling), so a long scroll must level off at 280 and settle at 160 instead of growing
 * with the number of tiles scrolled past (measured 876 before the budget existed).
 *
 * The browser
 * -----------
 * --chrome, else $KDT_CHROME / $CHROME_PATH, else the usual install locations. Node 22+ (the CDP
 * client uses the global WebSocket). No backend, no dataset: the fake paths do not exist on any
 * machine and nothing here reads the filesystem outside this repository's web/.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULTS = {
  tiles: 10000,
  steps: 40,
  stepPx: 500,
  subs: 20,
  web: path.join(REPO, "src", "kohya_dataset_tagger", "web"),
  out: "",
  keepScratch: false,
  chrome: "",
};
const FAKE_ROOT = "/gallery-probe/dataset";

function parseArgs(argv) {
  const options = { ...DEFAULTS };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    const next = () => {
      if (value === undefined) throw new Error(name + " needs a value");
      index += 1;
      return value;
    };
    if (name === "--tiles") options.tiles = Number(next());
    else if (name === "--steps") options.steps = Number(next());
    else if (name === "--step-px") options.stepPx = Number(next());
    else if (name === "--subs") options.subs = Number(next());
    else if (name === "--web") options.web = path.resolve(next());
    else if (name === "--out") options.out = next();
    else if (name === "--chrome") options.chrome = next();
    else if (name === "--keep-scratch") options.keepScratch = true;
    else if (name === "-h" || name === "--help") {
      process.stdout.write("usage: node tools/measure_gallery_loading.mjs [--tiles N] [--steps N] [--step-px N]\n" +
        "       [--subs N] [--web DIR] [--chrome EXE] [--out FILE] [--keep-scratch]\n");
      process.exit(0);
    } else throw new Error("unknown argument: " + name);
  }
  return options;
}

// ---- a real PNG, so no tile is a broken image ----------------------------
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    let value = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    crc = (crc >>> 8) ^ value;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function makePng(size) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = y * (size * 3 + 1) + 1 + x * 3;
      raw[offset] = 120;
      raw[offset + 1] = 120;
      raw[offset + 2] = 130;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- the canned dataset -------------------------------------------------
function buildListing(options) {
  const perSub = Math.max(1, Math.floor(options.tiles / options.subs));
  const images = [];
  const dirs = [];
  for (let sub = 0; sub < options.subs; sub += 1) {
    const dir = FAKE_ROOT + "/" + String(sub).padStart(2, "0") + "_post";
    const previews = [];
    for (let index = 1; index <= perSub; index += 1) {
      const imagePath = dir + "/" + String(index).padStart(4, "0") + ".png";
      images.push({ name: path.posix.basename(imagePath), path: imagePath, size: 1234, mtime: 1700000000, has_caption: true });
      if (previews.length < 9) previews.push(imagePath);
    }
    dirs.push({ name: path.posix.basename(dir), path: dir, image_count: perSub, preview_images: previews });
  }
  return { images, dirs };
}

function findChrome(explicit) {
  const candidates = [explicit, process.env.KDT_CHROME, process.env.CHROME_PATH, process.env.CHROME_BIN];
  for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
    if (!base) continue;
    candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
    candidates.push(path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"));
  }
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const chromePath = findChrome(options.chrome);
  if (!chromePath) {
    process.stderr.write("no Chromium browser found: pass --chrome <exe> or set KDT_CHROME\n");
    process.exit(2);
  }
  if (!fs.existsSync(path.join(options.web, "index.html"))) {
    process.stderr.write("no index.html under " + options.web + " (use --web <dir>)\n");
    process.exit(2);
  }
  const png = makePng(40);
  const { images, dirs } = buildListing(options);
  const requests = [];

  const send = (res, status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Content-Length": body.length, "Cache-Control": "no-store" });
    res.end(body);
  };
  const json = (res, data, status) => send(res, status || 200, "application/json; charset=utf-8", Buffer.from(JSON.stringify(data)));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      requests.push({ path: url.pathname });
      if (url.pathname === "/api/health") {
        return json(res, { ok: true, version: "gallery-probe", path_config: { allowed: false, host: "127.0.0.1" } });
      }
      if (url.pathname === "/api/roots") return json(res, { roots: [{ path: FAKE_ROOT, name: "probe", exists: true }] });
      if (url.pathname === "/api/fs/list") {
        const target = url.searchParams.get("path") || FAKE_ROOT;
        const recursive = url.searchParams.get("recursive") === "true";
        const inSub = dirs.find((entry) => entry.path === target);
        if (target !== FAKE_ROOT && !inSub) return json(res, { error: { code: "not_found", message: target } }, 404);
        const listed = recursive ? images : (inSub ? images.filter((image) => image.path.startsWith(target + "/")) : []);
        return json(res, {
          path: target,
          parent: target === FAKE_ROOT ? null : FAKE_ROOT,
          dirs: target === FAKE_ROOT ? dirs : [],
          images: listed,
          counts: { images: listed.length, dirs: target === FAKE_ROOT ? dirs.length : 0, captions: listed.length, missing_captions: 0 },
        });
      }
      if (url.pathname === "/api/tags/frequency") return json(res, { total_images: images.length, tags: [] });
      if (url.pathname === "/api/cache/status") return json(res, { stale: [] });
      if (url.pathname === "/api/dataset/toml/status") return json(res, { root: FAKE_ROOT, path: "", exists: false, mtime: 0, size: 0 });
      if (url.pathname === "/api/autotag/models") return json(res, { models: [] });
      if (url.pathname === "/api/autotag/model-roots") return json(res, { roots: [], models: [] });
      if (url.pathname === "/api/images/thumb") return send(res, 200, "image/png", png);
      if (url.pathname === "/api/images/meta") {
        return json(res, { path: "", width: 1024, height: 768, bytes: 1, mtime: 1, mode: "RGB", has_alpha: false });
      }
      return json(res, { error: { code: "probe_unknown_route", message: url.pathname } }, 404);
    }
    const file = path.resolve(path.join(options.web, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname)));
    if (!file.startsWith(path.resolve(options.web)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return send(res, 404, "text/plain; charset=utf-8", Buffer.from("not found"));
    }
    const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(file)]
      || "application/octet-stream";
    send(res, 200, type, fs.readFileSync(file));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const scratch = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "kdt-gallery-probe-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run",
    "--no-default-browser-check", "--window-size=1280,900", "--remote-debugging-port=0",
    "--user-data-dir=" + scratch, "about:blank"], { stdio: "ignore" });

  const finish = () => {
    try { chrome.kill(); } catch (error) { void error; }
    server.close();
    if (!options.keepScratch) fs.rmSync(scratch, { recursive: true, force: true });
  };

  try {
    const portFile = path.join(scratch, "DevToolsActivePort");
    for (let attempt = 0; attempt < 150 && !fs.existsSync(portFile); attempt += 1) await sleep(100);
    if (!fs.existsSync(portFile)) throw new Error("the browser never wrote DevToolsActivePort");
    const devPort = fs.readFileSync(portFile, "utf8").split("\n")[0];
    const targets = await (await fetch("http://127.0.0.1:" + devPort + "/json/list")).json();
    const page = targets.find((target) => target.type === "page");
    if (!page) throw new Error("the browser has no page target");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    let callId = 0;
    const pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    });
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = ++callId;
      pending.set(id, (message) => (message.error ? reject(new Error(method + ": " + JSON.stringify(message.error))) : resolve(message.result)));
      socket.send(JSON.stringify({ id, method, params: params || {} }));
    });
    const evaluate = async (expression) => {
      const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };

    await call("Page.enable");
    await call("Runtime.enable");
    await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await call("Page.navigate", { url: "http://127.0.0.1:" + port + "/index.html" });
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (await evaluate('document.querySelectorAll("#gallery .dir-card, #gallery .tile").length > 0')) break;
      await sleep(100);
    }
    const toggledAt = Date.now();
    await evaluate('(() => { const box = document.getElementById("recursive-toggle"); box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (await evaluate('document.querySelectorAll("#gallery .tile").length >= ' + (options.tiles - 1))) break;
      await sleep(100);
    }
    const renderMs = Date.now() - toggledAt;
    await sleep(1500);
    const beforeScroll = await evaluate('({ tiles: document.querySelectorAll("#gallery .tile").length, loaded: document.querySelectorAll(".tile-img.is-loaded").length, geometry: (() => { const frame = document.querySelector("#gallery .tile-frame"); const image = document.querySelector("#gallery .tile-img"); if (!frame || !image) return null; const a = frame.getBoundingClientRect(); const b = image.getBoundingClientRect(); return { frameWidth: Math.round(a.width), frameHeight: Math.round(a.height), imageWidth: Math.round(b.width), imageHeight: Math.round(b.height) }; })() })');
    const thumbsBeforeScroll = requests.filter((entry) => entry.path === "/api/images/thumb").length;

    const scroll = options.steps > 0
      ? await evaluate("new Promise(async (resolve) => {"
        + " const gallery = document.getElementById(\"gallery\");"
        + " const frames = []; let last = performance.now(); let alive = true;"
        + " const tick = (now) => { frames.push(Math.round(now - last)); last = now; if (alive) requestAnimationFrame(tick); };"
        + " requestAnimationFrame(tick);"
        + " const steps = [];"
        + " for (let index = 0; index < " + options.steps + "; index += 1) {"
        + "   const started = performance.now();"
        + "   gallery.scrollTop = gallery.scrollTop + " + options.stepPx + ";"
        + "   await new Promise((done) => setTimeout(done, 120));"
        + "   steps.push({ took: Math.round(performance.now() - started), top: Math.round(gallery.scrollTop),"
        + "     loaded: document.querySelectorAll(\".tile-img.is-loaded\").length });"
        + " }"
        + " alive = false;"
        + " await new Promise((done) => setTimeout(done, 1500));"
        + " resolve({ frames, steps, loaded: document.querySelectorAll(\".tile-img.is-loaded\").length,"
        + "   scrollTop: gallery.scrollTop, scrollHeight: gallery.scrollHeight });"
        + "})")
      : { frames: [], steps: [], loaded: beforeScroll.loaded, scrollTop: 0, scrollHeight: 0 };

    const sorted = scroll.frames.slice().sort((a, b) => a - b);
    const maxLoaded = scroll.steps.reduce((most, step) => Math.max(most, step.loaded), beforeScroll.loaded);
    const report = {
      browser: chromePath,
      web: options.web,
      tiles: beforeScroll.tiles,
      steps: options.steps,
      renderMs,
      beforeScroll: beforeScroll,
      frames: {
        count: sorted.length,
        p50: sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : null,
        p95: sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : null,
        max: sorted.length ? sorted[sorted.length - 1] : null,
        over100ms: sorted.filter((value) => value > 100).length,
      },
      scrollTookMs: scroll.steps.map((step) => step.took),
      //: Decoded bitmaps that stayed in the page; the gallery's resident budget
      //: (gallery.js THUMB_RESIDENT_BUDGET, 240) caps this, so it must level off
      //: instead of growing with the number of tiles scrolled past.
      decoded: { maxDuringScroll: maxLoaded, atEnd: scroll.loaded },
      thumbnails: {
        beforeScroll: thumbsBeforeScroll,
        total: requests.filter((entry) => entry.path === "/api/images/thumb").length,
      },
      end: { loaded: scroll.loaded, scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight },
      scratch: options.keepScratch ? scratch : null,
    };
    const text = JSON.stringify(report, null, 1);
    process.stdout.write(text + "\n");
    if (options.out) fs.writeFileSync(options.out, text + "\n", "utf8");
    socket.close();
    finish();
    process.exit(0);
  } catch (error) {
    finish();
    process.stderr.write("gallery probe failed: " + (error && error.stack ? error.stack : String(error)) + "\n");
    process.exit(1);
  }
}

main().catch((error) => {
  process.stderr.write("gallery probe failed: " + String(error) + "\n");
  process.exit(1);
});