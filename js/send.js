// Huecast sender: a file → a looping stream of QR codes on a canvas.
//
// Black and white: one ordinary QR code per frame.
// Green + magenta: two QR codes per frame. Code A lives in the green light,
// code B in red + blue (magenta). Where both are light the pixel is white,
// where both are dark it's black. The receiver pulls them apart again.
// RGB: three codes per frame, one in each of the red, green and blue lights.

import { HEADER, buildMessage, packBlock } from "./protocol.js?v=16";
import qrcodegen from "../vendor/qrcodegen.mjs?v=16";
import { WirehairEncoderRaw } from "../vendor/wirehair.mjs?v=16";

const $ = (id) => document.getElementById(id);
const canvas = $("qr");
const ctx = canvas.getContext("2d");
const QUIET = 4; // modules of border around each code

let stream = null; // { encoder, version, timer }
// Each start() gets a number; a start that finishes after a newer one began
// (settings changed while a file was being prepared) quietly gives up, so
// only one timer ever draws codes.
let startGen = 0;

const { QrCode, QrSegment } = qrcodegen;
// A fixed mask pattern: choosing the "best" of the 8 for every code is what
// made generation slow (7.5 ms → 0.36 ms per code at version 15, measured).
// Readers don't care which mask is used.
const MASK = 0;

function qrMatrix(bytes, version) {
  const qr = QrCode.encodeSegments([QrSegment.makeBytes(Array.from(bytes))], QrCode.Ecc.LOW, version, version, MASK, false);
  const n = qr.size;
  const dark = new Uint8Array(n * n);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) dark[r * n + c] = qr.getModule(c, r) ? 1 : 0;
  return { n, dark };
}

/** Smallest QR version holding `length` bytes at ECC L. */
function versionFor(length) {
  return QrCode.encodeSegments([QrSegment.makeBytes(new Array(length).fill(0))], QrCode.Ecc.LOW, 1, 40, MASK, false).version;
}

/** Draw one frame: `codes` is 1 (black/white), 2 (green, magenta) or 3 (red, green, blue) matrices. */
function drawFrame(codes, borderLevel) {
  const n = codes[0].n;
  const size = n + 2 * QUIET;
  if (canvas.width !== size) {
    canvas.width = size;
    canvas.height = size;
  }
  const img = ctx.createImageData(size, size);
  const px = new Uint32Array(img.data.buffer);
  px.fill((0xff000000 | (borderLevel << 16) | (borderLevel << 8) | borderLevel) >>> 0);
  const [a, b, c3] = codes;
  for (let r = 0; r < n; r++) {
    const row = (r + QUIET) * size + QUIET;
    for (let c = 0; c < n; c++) {
      const i = r * n + c;
      let v;
      if (!b) {
        v = a.dark[i] ? 0 : 0xffffff; // black / white
      } else if (c3) {
        const r = a.dark[i] ? 0 : 0xff; // code A: red
        const g = b.dark[i] ? 0 : 0xff; // code B: green
        const bl = c3.dark[i] ? 0 : 0xff; // code C: blue
        v = (bl << 16) | (g << 8) | r;
      } else {
        const g = a.dark[i] ? 0 : 0xff; // code A: green
        const m = b.dark[i] ? 0 : 0xff; // code B: red + blue
        v = (m << 16) | (g << 8) | m; // ABGR little-endian: R low byte
      }
      px[row + c] = (0xff000000 | v) >>> 0;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function stop() {
  if (stream?.timer) clearInterval(stream.timer);
  stream?.encoder.free();
  stream = null;
}

// Two kinds of settings:
//   - file and bytes per code: need a new message, encoder and session;
//   - colour mode, fps, border: only change how codes are shown, so they
//     apply to the running session. The receiver keeps its progress.
let live = { perFrame: 1, fps: 20, borderLevel: 188 };

function readLive() {
  const mode = $("mode").value;
  live = {
    perFrame: mode === "rgb" ? 3 : mode === "gm" ? 2 : 1,
    fps: Number($("fps").value),
    borderLevel: Number($("border").value),
  };
}

function applyLive() {
  readLive();
  if (!stream) return;
  clearInterval(stream.timer);
  stream.tick();
  stream.timer = setInterval(stream.tick, 1000 / live.fps);
  showStatus();
}

function showStatus() {
  if (!stream) return;
  const { file, size, compressed, message, blocks, version } = stream;
  const bestSeconds = blocks / live.perFrame / live.fps;
  $("status").textContent =
    `${file.name} · ${size.toLocaleString()} bytes` +
    (compressed ? ` (gzip → ${message.length.toLocaleString()})` : "") +
    ` · needs any ~${blocks} codes · ` +
    `QR version ${version} · ${live.perFrame} code${live.perFrame > 1 ? "s" : ""} per frame · ` +
    `fastest possible ≈ ${bestSeconds.toFixed(1)} s`;
}

async function start() {
  const gen = ++startGen;
  stop();
  const file = currentFile;
  if (!file) {
    $("status").textContent = "Choose a file or type some text to start.";
    return;
  }
  const bytesPerCode = Number($("bytes").value);
  $("status").textContent = `Preparing ${file.name}…`;
  let built;
  try {
    built = await buildMessage(file);
  } catch (e) {
    if (gen === startGen) $("status").textContent = String(e.message || e);
    return;
  }
  if (gen !== startGen) return;
  const { message, size, compressed } = built;
  // Wirehair needs at least two blocks; tiny files get smaller blocks.
  const blockSize = Math.min(bytesPerCode - HEADER, Math.ceil(message.length / 2));
  const blocks = Math.ceil(message.length / blockSize);
  if (blocks > 64000) {
    $("status").textContent = "File too big for this code size: choose more bytes per code.";
    return;
  }
  const encoder = await WirehairEncoderRaw.create();
  if (gen !== startGen) {
    encoder.free();
    return;
  }
  stop();
  try {
    encoder.setMessage(message, blockSize);
  } catch (e) {
    encoder.free();
    $("status").textContent = `Couldn't prepare this file: ${e.message || e}`;
    return;
  }
  const session = (Math.random() * 0xffff) | 0;
  const version = versionFor(HEADER + blockSize);
  // Every code is a new block: block ids just count up forever.
  let blockId = 0;
  const next = () => {
    const data = encoder.encode(blockId).slice();
    return packBlock(session, message.length, blockId++, blockSize, data);
  };
  const tick = () => {
    const codes = [];
    for (let k = 0; k < live.perFrame; k++) codes.push(qrMatrix(next(), version));
    drawFrame(codes, live.borderLevel);
  };
  readLive();
  stream = { encoder, version, tick, timer: 0, file, size, compressed, message, blocks };
  tick();
  stream.timer = setInterval(tick, 1000 / live.fps);
  fitCanvas(); // after the first frame, so the canvas has its real size
  showStatus();
}

function fitCanvas() {
  const full = document.body.classList.contains("full");
  const side = full
    ? Math.min(window.innerWidth, window.innerHeight)
    : Math.min(window.innerWidth - 32, window.innerHeight * 0.75, 900);
  // Whole screen pixels per QR square: every square the same size, so no
  // squares are a pixel thinner than their neighbours.
  const dpr = window.devicePixelRatio || 1;
  const n = canvas.width;
  const snapped = n > 16 && side * dpr >= n ? (Math.floor((side * dpr) / n) * n) / dpr : side;
  canvas.style.width = `${snapped}px`;
  canvas.style.height = `${snapped}px`;
}

let currentFile = null;
$("file").addEventListener("change", () => {
  currentFile = $("file").files[0] ?? null;
  void start();
});
// Text: sent exactly like a file (named text.txt), so it's gzipped,
// fountain-coded and SHA-256 checked the same way. The receiver shows it on
// screen with a Copy button.
function sendText() {
  const text = $("text").value;
  if (!text) {
    $("status").textContent = "Type or paste some text first.";
    return;
  }
  currentFile = new File([text], "text.txt", { type: "text/plain;charset=utf-8" });
  void start();
}
$("send-text").addEventListener("click", sendText);
$("text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    sendText();
  }
});
$("text").addEventListener("input", () => {
  const n = new TextEncoder().encode($("text").value).length;
  $("text-count").textContent = n ? `${n.toLocaleString()} bytes` : "";
});
$("sample").addEventListener("click", () => {
  const words = [];
  for (let i = 0; i < 4000; i++) words.push(`huecast-${i.toString(36)}`);
  currentFile = new File([words.join(" ")], "sample.txt", { type: "text/plain" });
  void start();
});
$("bytes").addEventListener("change", () => void start());
for (const id of ["mode", "fps", "border"]) $(id).addEventListener("change", applyLive);
canvas.addEventListener("click", () => {
  document.body.classList.toggle("full");
  fitCanvas();
});
window.addEventListener("resize", fitCanvas);
fitCanvas();
