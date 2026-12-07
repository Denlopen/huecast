// Huecast receiver: camera → split the colours → read each QR → rebuild
// the file → check its SHA-256.
//
// All of the colour work below happens in two Web Workers
// (js/decode-worker.js), one per code; the page only cuts out the crop.
//
// Each camera frame is split into two grey images, A (the green code) and
// B (the magenta code). A camera doesn't see the colours cleanly: magenta
// light leaks into its green pixels and the other way round. So the receiver
// measures the colours it actually sees, on every frame:
//   - black   = the darkest pixels
//   - green   = the pixels most green relative to red + blue
//   - magenta = the pixels most red + blue relative to green
// and then, for each pixel, works out how much of the green code's light and
// how much of the magenta code's light add up to what the camera saw (least
// squares, three colour readings for two unknowns). A black-and-white code
// shows up in both images, so the same reader handles both modes.
//
// ZXing (zxing-wasm, the ZXing C++ reader compiled to WebAssembly) reads each
// image; once a code has been found, only the area around it is searched,
// which keeps phones fast.

import { parseBlock, sha256Hex, splitMessage } from "./protocol.js?v=16";
import { WirehairDecoderRaw, Wirehair_Success, initWirehairModule } from "../vendor/wirehair.mjs?v=16";

// Decode workers (js/decode-worker.js) come in pairs, one per colour, so
// both codes are read in parallel off the page's main thread. Phones with 6+
// cores get two pairs, so a new camera frame can start while the previous one
// is still being read (?pairs=1 or ?pairs=2 to override).
const QS = new URLSearchParams(location.search);
const CORES = navigator.hardwareConcurrency || 4;
// iPhones report 4 cores to web pages (they have 6), so 4 counts as enough.
const PAIRS = Math.max(1, Math.min(4, Number(QS.get("pairs")) || (CORES >= 4 ? 2 : 1)));
// Shrink the crop so each QR square is about this many pixels: much less
// work per frame (an iPhone measured 6.4 px/square, 15 + 30 + 14 ms per frame,
// 13.5 of 56 frames checked). 3 px loses codes in tests; 4.5 is the default.
// ?px=0 turns it off, ?px=4 etc. to experiment.
const TARGET_PX = QS.has("px") ? Number(QS.get("px")) : 4.5;
let modulePx = 0; // camera pixels per QR square, measured from the last code
// Each "pair" is really a group of three workers: green, magenta/red, blue.
// The third only works when the sender is in RGB mode.
const PER_GROUP = 3;
const WORKER_URL = new URL("./decode-worker.js?v=16", import.meta.url);
const workers = Array.from({ length: PAIRS * PER_GROUP }, () => new Worker(WORKER_URL));
let colourMode = "bw"; // what the workers last saw: "bw", "gm" or "rgb"
const pairBusy = new Array(PAIRS).fill(false);
let nextId = 1;
// A worker that never answers (crashed, out of memory) would keep its group
// "busy" forever and freeze the receiver. After 3 s it's replaced.
const WORKER_TIMEOUT_MS = 3000;
function decodeIn(index, msg, transfer) {
  const worker = workers[index];
  return new Promise((resolve) => {
    const id = nextId++;
    const done = (data) => {
      clearTimeout(timer);
      worker.removeEventListener("message", onMsg);
      resolve(data);
    };
    const onMsg = (e) => {
      if (e.data.id === id) done(e.data);
    };
    const timer = setTimeout(() => {
      worker.terminate();
      workers[index] = new Worker(WORKER_URL);
      stats.workerRestarts++;
      done({ id, error: "timeout", ms: { prep: 0, decode: 0 } });
    }, WORKER_TIMEOUT_MS);
    worker.addEventListener("message", onMsg);
    worker.postMessage({ ...msg, id }, transfer);
  });
}

const $ = (id) => document.getElementById(id);
const video = $("video");
const work = document.createElement("canvas");
const wctx = work.getContext("2d", { willReadFrequently: true });
const MAX_W = 960;

let running = false;
let session = null; // the transfer shown on screen: { id, decoder, blocks, got, firstAt, done }
// Every session seen recently, by id. A stray code from another session (an
// old sender tab, a second screen) starts its own entry instead of wiping
// the progress of the one being received.
const sessions = new Map();
const MAX_SESSIONS = 4;
let box = null; // last code position in work-canvas pixels {x, y, w, h}
let misses = 0;
const stats = { frames: 0, camFrames: 0, skipped: 0, readA: 0, readB: 0, readC: 0, start: 0, decodeMs: 0, prepMs: 0, workerPrepMs: 0, workerRestarts: 0 };
let cameraInfo = "";
// The page reads the camera crop's pixels (~6 ms) and the workers do the
// colour maths and the reading. Handing the workers ImageBitmaps to draw
// themselves was measured SLOWER (42–62 ms per frame for the pixel copy in
// the worker), so it's only an experiment: add ?bitmap to the URL.
const WORKER_PIXELS = new URLSearchParams(location.search).has("bitmap") && typeof OffscreenCanvas !== "undefined";

async function startCamera() {
  $("start").disabled = true;
  try {
    // Ask for 60 fps: more frames means more chances to catch each code
    // cleanly between screen changes, and shorter exposures (less blur).
    // Phones that can't do it fall back to 30 by themselves.
    const media = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
      audio: false,
    });
    video.srcObject = media;
    await video.play();
    await tuneCamera(media.getVideoTracks()[0]);
  } catch (e) {
    $("status").textContent = `Camera failed: ${e.message || e}`;
    $("start").disabled = false;
    return;
  }
  await initWirehairModule();
  running = true;
  stats.start = performance.now();
  $("status").textContent = "Point the camera at the sender's code.";
  loop();
}

// ---- camera tuning (Android Chrome and iOS Safari, whatever each supports) --
// Every control is feature-detected from the camera's own capabilities, so a
// phone only shows the controls it really has.
async function tuneCamera(track) {
  const caps = track.getCapabilities?.() || {};
  // Keep refocusing as the phone moves (Android); iOS does this by default.
  if (caps.focusMode?.includes("continuous")) {
    await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
  }
  const panel = $("camera-controls");
  panel.replaceChildren();
  // Zoom lets the phone stand further back (phones can't focus closer than
  // ~10 cm) while the code still fills the view.
  addSlider(panel, track, caps, "zoom", "Zoom", (v) => `${v.toFixed(1)}×`);
  // Exposure: turn it down if the white border or bright codes look blown out.
  addSlider(panel, track, caps, "exposureCompensation", "Exposure", (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} EV`);
  panel.hidden = panel.childElementCount === 0;
  const st = track.getSettings?.() || {};
  cameraInfo = `${st.width || "?"}×${st.height || "?"} @ ${st.frameRate ? Math.round(st.frameRate) : "?"} fps` + (st.focusMode ? ` · focus ${st.focusMode}` : "");
}

function addSlider(panel, track, caps, key, label, fmt) {
  const c = caps[key];
  if (!c || typeof c.min !== "number" || c.max <= c.min) return;
  const now = track.getSettings?.()[key] ?? c.min;
  const wrap = document.createElement("label");
  wrap.className = "slider";
  const text = document.createElement("span");
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(c.min);
  input.max = String(c.max);
  input.step = String(c.step || (c.max - c.min) / 20);
  input.value = String(now);
  text.textContent = `${label} ${fmt(Number(now))}`;
  input.addEventListener("input", () => {
    const v = Number(input.value);
    text.textContent = `${label} ${fmt(v)}`;
    track.applyConstraints({ advanced: [{ [key]: v }] }).catch(() => {});
  });
  wrap.append(text, input);
  panel.append(wrap);
}

// ---- frame scheduling ------------------------------------------------------
// Each new camera frame is handled once: requestVideoFrameCallback fires per
// decoded camera frame (Chrome, Safari 15.4+); elsewhere we poll each screen
// refresh and skip frames we've seen. A frame goes to a free worker pair; if
// every pair is busy, it's skipped rather than queued (old frames are stale).
function loop() {
  if (typeof video.requestVideoFrameCallback === "function") {
    const onFrame = () => {
      if (!running) return;
      newFrame();
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  } else {
    let last = -1;
    const tick = () => {
      if (!running) return;
      if (video.currentTime !== last) {
        last = video.currentTime;
        newFrame();
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}

function newFrame() {
  stats.camFrames++;
  const pair = pairBusy.indexOf(false);
  if (pair < 0) {
    stats.skipped++;
    return;
  }
  pairBusy[pair] = true;
  processFrame(pair)
    .catch((e) => console.error(e))
    .finally(() => (pairBusy[pair] = false));
}

/** QR version that holds `n` bytes at ECC L in byte mode (what the sender uses). */
const CAP_L = [0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858, 929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431, 2563, 2699, 2809, 2953];
function qrVersionFor(n) {
  for (let v = 1; v <= 40; v++) if (CAP_L[v] >= n) return v;
  return 40;
}

async function processFrame(pair) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;
  // Work at up to MAX_W pixels wide; crop near the last code if there is one.
  const scale = Math.min(1, MAX_W / vw);
  const W = Math.round(vw * scale);
  const H = Math.round(vh * scale);
  let x = 0, y = 0, w = W, h = H;
  if (box && misses < 8) {
    const pad = Math.max(box.w, box.h) * 0.25;
    x = Math.max(0, Math.floor(box.x - pad));
    y = Math.max(0, Math.floor(box.y - pad));
    w = Math.min(W - x, Math.ceil(box.w + 2 * pad));
    h = Math.min(H - y, Math.ceil(box.h + 2 * pad));
  }
  const t0 = performance.now();
  stats.frames++;
  // Output size of the crop: full detail, or shrunk to ~TARGET_PX per square.
  const shrink = TARGET_PX && modulePx > TARGET_PX * 1.15 && box ? TARGET_PX / modulePx : 1;
  const ow = Math.max(1, Math.round(w * shrink));
  const oh = Math.max(1, Math.round(h * shrink));
  let jobs;
  if (WORKER_PIXELS) {
    // Two GPU-side crops, one per worker; the page never touches pixels.
    const crop = () =>
      createImageBitmap(video, x / scale, y / scale, w / scale, h / scale, { resizeWidth: ow, resizeHeight: oh, resizeQuality: "low" });
    const planes = colourMode === "rgb" ? 3 : 2;
    const bms = await Promise.all(Array.from({ length: planes }, crop));
    stats.prepMs += performance.now() - t0;
    jobs = bms.map((bm, k) => decodeIn(pair * PER_GROUP + k, { plane: k, bitmap: bm, w: ow, h: oh }, [bm]));
  } else {
    // Draw only the crop (not the whole frame), straight at its output size.
    if (work.width < ow || work.height < oh) {
      work.width = Math.max(work.width, ow);
      work.height = Math.max(work.height, oh);
    }
    wctx.drawImage(video, x / scale, y / scale, w / scale, h / scale, 0, 0, ow, oh);
    const rgba = wctx.getImageData(0, 0, ow, oh).data;
    const planes = colourMode === "rgb" ? 3 : 2;
    const bufs = [rgba, ...Array.from({ length: planes - 1 }, () => rgba.slice())];
    stats.prepMs += performance.now() - t0;
    jobs = bufs.map((b, k) => decodeIn(pair * PER_GROUP + k, { plane: k, rgba: b.buffer, w: ow, h: oh }, [b.buffer]));
  }
  const results = await Promise.all(jobs);
  colourMode = results[0].mode || colourMode;
  stats.workerPrepMs += Math.max(...results.map((r) => r.ms.prep));
  stats.decodeMs += Math.max(...results.map((r) => r.ms.decode));
  let found = false;
  const perSession = new Map(); // session → block ids read in this frame
  for (const [r, key] of results.map((r, k) => [r, ["readA", "readB", "readC"][k]])) {
    if (!r.bytes) continue;
    const chunk = parseBlock(r.bytes);
    if (!chunk) continue;

    stats[key]++;
    found = true;
    const p = r.position;
    const xs = [p.topLeft.x, p.topRight.x, p.bottomLeft.x, p.bottomRight.x].map((v) => v / shrink);
    const ys = [p.topLeft.y, p.topRight.y, p.bottomLeft.y, p.bottomRight.y].map((v) => v / shrink);
    box = { x: x + Math.min(...xs), y: y + Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    // QR side in squares = 17 + 4 × version; the version is in the code's size.
    const modules = 17 + 4 * qrVersionFor(r.bytes.length);
    modulePx = Math.max(box.w, box.h) / modules;
    const s = accept(chunk);
    if (!perSession.has(s)) perSession.set(s, new Set());
    perSession.get(s).add(chunk.blockId);
  }
  // Different codes in one frame = a colour mode; the same code twice (or
  // only one) = black and white.
  for (const [s, ids] of perSession) if (ids.size >= 2) s.colours = Math.max(s.colours, ids.size, colourMode === "rgb" ? 3 : 2);
  misses = found ? 0 : misses + 1;
  if (misses >= 8) box = null;
  if (stats.frames % 3 === 0) showProgress();
}

function accept(block) {
  const key = `${block.session}:${block.messageLength}:${block.blockSize}`;
  let s = sessions.get(key);
  if (!s) {
    // Make room: drop the least recently used session.
    if (sessions.size >= MAX_SESSIONS) {
      const [oldKey, old] = [...sessions].sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
      old.decoder?.free();
      old.decoder = null;
      sessions.delete(oldKey);
    }
    const decoder = new WirehairDecoderRaw();
    decoder.init(block.messageLength, block.blockSize);
    s = {
      id: block.session,
      messageLength: block.messageLength,
      decoder,
      blocks: Math.ceil(block.messageLength / block.blockSize),
      blockSize: block.blockSize,
      colours: 1,
      got: 0,
      firstAt: performance.now(),
      lastAt: performance.now(),
      framesAtStart: stats.frames,
      done: false,
    };
    sessions.set(key, s);
  }
  s.lastAt = performance.now();
  if (s.done) return s;
  const r = s.decoder.decode(block.blockId, block.data);
  if (r === false) return s; // seen this block already
  s.got++;
  // Show the session that's making progress (more codes than the current one).
  if (s !== session && (!session || session.done || s.got > session.got)) {
    session = s;
    $("result").hidden = true;
  }
  if (r === Wirehair_Success) void finish(s);
  return s;
}

let lastDownloadUrl = null;
async function finish(s) {
  s.done = true;
  // At least one camera frame's time, so a file that arrives in a single
  // frame doesn't show 0 s and an infinite (or 0 ÷ 0) speed.
  const seconds = Math.max((performance.now() - s.firstAt) / 1000, 1 / 30);
  const frames = stats.frames - s.framesAtStart;
  let details, bytes;
  try {
    ({ details, bytes } = await splitMessage(s.decoder.recover()));
  } catch (e) {
    $("verdict").textContent = `Couldn't rebuild the file: ${e.message || e}`;
    $("verdict").className = "bad";
    $("result").hidden = false;
    return;
  } finally {
    s.decoder?.free();
    s.decoder = null;
  }
  session = s;
  const hash = await sha256Hex(bytes);
  const ok = hash === details.sha256 && bytes.length === details.size;
  s.name = details.name;
  showProgress();
  const link = $("download");
  if (lastDownloadUrl) URL.revokeObjectURL(lastDownloadUrl);
  lastDownloadUrl = URL.createObjectURL(new Blob([bytes], { type: details.type }));
  link.href = lastDownloadUrl;
  link.download = details.name;
  link.textContent = `Save ${details.name}`;
  // Text (typed on the sender, or any small text file): show it right here.
  const isText = ok && /^text\//.test(details.type || "");
  const fits = bytes.length <= 1_000_000;
  $("text-result").hidden = !isText;
  if (isText) {
    $("received-text").value = fits ? new TextDecoder().decode(bytes) : "This text is over 1 MB, too long to show here: use Save below.";
    $("copy-text").hidden = !fits;
  }
  $("verdict").textContent = ok
    ? `SHA-256 verified ✓ · ${bytes.length.toLocaleString()} bytes in ${seconds.toFixed(1)} s · file ${(bytes.length / 1024 / seconds).toFixed(1)} KB/s` +
      (details.gzip ? ` (air ${((s.got * (s.blockSize + 14)) / 1024 / seconds).toFixed(1)} KB/s after gzip)` : "") +
      ` · ${s.got} codes used for ${s.blocks} blocks`
    : "SHA-256 mismatch ✗ — the file is corrupt, don't trust it";
  $("verdict").className = ok ? "ok" : "bad";
  $("result").hidden = false;
  addResult({
    when: new Date().toLocaleTimeString(),
    file: details.name,
    bytes: bytes.length,
    gzip: !!details.gzip,
    mode: modeName(s.colours),
    codeBytes: s.blockSize + 14,
    seconds: Number(seconds.toFixed(2)),
    kbs: Number((bytes.length / 1024 / seconds).toFixed(1)),
    // What actually crossed the air (after gzip): codes received × code size.
    airKbs: Number(((s.got * (s.blockSize + 14)) / 1024 / seconds).toFixed(1)),
    codes: `${s.got}/${s.blocks}`,
    // Camera frames checked per second during this transfer.
    framesPerSec: Number((frames / Math.max(seconds, 0.01)).toFixed(1)),
    ok,
  });
}

// ---- results table (kept in this browser, so runs can be compared) -----
const RESULTS_KEY = "huecast-results";
const loadResults = () => {
  try {
    return JSON.parse(localStorage.getItem(RESULTS_KEY) || "[]");
  } catch {
    return [];
  }
};
function addResult(r) {
  const all = loadResults();
  all.push(r);
  localStorage.setItem(RESULTS_KEY, JSON.stringify(all.slice(-50)));
  renderResults();
}
function renderResults() {
  const all = loadResults();
  $("no-results").hidden = all.length > 0;
  $("results").hidden = all.length === 0;
  const body = $("results").tBodies[0];
  body.replaceChildren();
  for (const r of all.slice().reverse()) {
    const tr = document.createElement("tr");
    for (const v of [r.when, r.mode, `${r.codeBytes} B`, `${(r.bytes / 1024).toFixed(1)} KB${r.gzip ? " (gzip)" : ""}`, `${r.seconds} s`, `${r.kbs} KB/s`, r.airKbs != null ? `${r.airKbs} KB/s` : "—", r.codes, r.ok ? "✓" : "✗"]) {
      const td = document.createElement("td");
      td.textContent = String(v);
      tr.append(td);
    }
    body.append(tr);
  }
}
$("copy-results").addEventListener("click", async () => {
  const lines = ["when\tmode\tcode bytes\tfile\tbytes\tgzip\tseconds\tfile KB/s\tair KB/s\tcodes used/needed\tframes/s checked\tSHA-256 ok"];
  for (const r of loadResults()) lines.push([r.when, r.mode, r.codeBytes, r.file, r.bytes, r.gzip, r.seconds, r.kbs, r.airKbs ?? "", r.codes, r.framesPerSec, r.ok].join("\t"));
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    $("copy-results").textContent = "Copied ✓";
  } catch {
    $("copy-results").textContent = "Copy failed";
  }
  setTimeout(() => ($("copy-results").textContent = "Copy results"), 1500);
});
$("copy-text").addEventListener("click", async () => {
  const btn = $("copy-text");
  try {
    await navigator.clipboard.writeText($("received-text").value);
    btn.textContent = "Copied ✓";
  } catch {
    // Clipboard blocked: select it so the phone's own Copy works.
    $("received-text").select();
    btn.textContent = "Select-all done, copy manually";
  }
  setTimeout(() => (btn.textContent = "Copy text"), 1500);
});
$("clear-results").addEventListener("click", () => {
  localStorage.removeItem(RESULTS_KEY);
  renderResults();
});
renderResults();

const modeName = (n) => (n >= 3 ? "red + green + blue" : n === 2 ? "green + magenta" : "black and white");

function showProgress() {
  const secs = (performance.now() - stats.start) / 1000;
  if (session) {
    const pct = Math.min(100, Math.round((100 * session.got) / session.blocks));
    $("bar").style.width = `${pct}%`;
    $("status").textContent = session.done
      ? `Done: ${session.name}.`
      : `Receiving · ${session.got} of ~${session.blocks} codes (${pct}%)`;
    if (!session.done) {
      // Live speed: what has arrived so far, and a rough time to go.
      const el = (performance.now() - session.firstAt) / 1000;
      const perSec = session.got / Math.max(el, 0.1);
      const kbs = (session.got * session.blockSize) / 1024 / Math.max(el, 0.1);
      const left = perSec > 0 ? Math.max(0, session.blocks - session.got) / perSec : 0;
      $("live").textContent =
        `${el.toFixed(1)} s · ${perSec.toFixed(1)} codes/s · ${kbs.toFixed(1)} KB/s so far · ~${left.toFixed(0)} s to go · ` +
        `${session.colours > 1 ? modeName(session.colours) : "black and white (so far)"} · ${session.blockSize + 14} B codes`;
    } else {
      $("live").textContent = "";
    }
  }
  $("stats").textContent =
    `Camera ${cameraInfo}: ${(stats.camFrames / Math.max(secs, 0.01)).toFixed(1)} frames/s arriving, ` +
    `${(stats.frames / Math.max(secs, 0.01)).toFixed(1)} checked (${PAIRS} worker pair${PAIRS > 1 ? "s" : ""}, ${CORES} cores${TARGET_PX ? `, shrink to ${TARGET_PX} px/square` : ""}) · ` +
    (modulePx ? `${modulePx.toFixed(1)} px per QR square · ` : "") +
    `page ${(stats.prepMs / Math.max(1, stats.frames)).toFixed(0)} ms · workers: colours ${(stats.workerPrepMs / Math.max(1, stats.frames)).toFixed(0)} ms + read ${(stats.decodeMs / Math.max(1, stats.frames)).toFixed(0)} ms per frame${WORKER_PIXELS ? " (bitmap mode)" : ""} · ` +
    `colours seen: ${colourMode} · green/white reads ${stats.readA} · ${colourMode === "rgb" ? "red" : "magenta"} reads ${stats.readB}` +
    (stats.readC ? ` · blue reads ${stats.readC}` : "") +
    (stats.workerRestarts ? ` · workers restarted ${stats.workerRestarts}` : "");
}

$("start").addEventListener("click", () => void startCamera());
