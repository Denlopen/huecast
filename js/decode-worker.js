// Huecast decode worker. The receiver runs one of these per colour code,
// so all the per-frame work happens off the page's main thread and in
// parallel:
//   1. get the camera crop's pixels (an ImageBitmap drawn on an
//      OffscreenCanvas, or raw RGBA on browsers without one);
//   2. measure the colours (black / red / green / blue / magenta) and smooth them;
//   3. build this worker's grey image (one code's light);
//   4. read the QR code with ZXing.
// Both workers see the same pixels, so their colour measurements agree.

importScripts("../vendor/zxing-reader.js?v=16");

const ready = ZXingWASM.prepareZXingModule({
  overrides: { locateFile: (path) => new URL(`../vendor/${path}`, self.location.href).href },
  fireImmediately: true,
});
const READ = {
  formats: ["QRCode"],
  tryHarder: true,
  tryRotate: false,
  tryInvert: false,
  tryDownscale: true,
  maxNumberOfSymbols: 1,
};

let canvas = null;
let ctx = null;
let cal = null; // { mode, black, rows }, smoothed over frames

// Colour model. The camera sees each pixel as black + (light from each code
// that's switched on there). We measure, in this crop, what black and each
// code's light look like to *this* camera, then solve for how much of each
// light is present (least squares). Three cases, detected from the picture:
//   rgb: three separate primaries (red, green, blue codes) → 3×3 solve;
//   gm:  green and magenta only (red and blue always together) → 2 colours;
//   bw:  no distinct colours → plain grey.
function sample(rgba, n) {
  const step = Math.max(1, Math.floor(n / 6000)); // ~6k samples
  const count = Math.ceil(n / step);
  const idx = new Uint32Array(count);
  for (let i = 0, k = 0; i < n; i += step, k++) idx[k] = i * 4;
  return idx;
}

/**
 * Mean colour of the top 4 % of samples by score(r, g, b). Linear time: a
 * histogram of the (integer) scores finds the cut-off, no sorting.
 */
const hist = new Uint32Array(2048);
function topMean(rgba, idx, score) {
  const count = idx.length;
  const sc = new Int16Array(count);
  hist.fill(0);
  for (let k = 0; k < count; k++) {
    const o = idx[k];
    const v = Math.round(score(rgba[o], rgba[o + 1], rgba[o + 2])) + 1024; // scores lie in ±765
    sc[k] = v;
    hist[v]++;
  }
  const take = Math.max(5, Math.floor(count * 0.04));
  let cut = 2047;
  for (let seen = 0; cut > 0 && seen + hist[cut] < take; cut--) seen += hist[cut];
  const m = [0, 0, 0];
  let n = 0;
  for (let k = 0; k < count; k++) {
    if (sc[k] < cut) continue;
    const o = idx[k];
    m[0] += rgba[o];
    m[1] += rgba[o + 1];
    m[2] += rgba[o + 2];
    n++;
  }
  return m.map((v) => v / n);
}

const sub = (x, y) => x.map((v, i) => v - y[i]);
const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
const len = (x) => Math.sqrt(dot(x, x));
const cross = (x, y) => [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];

function calibrate(rgba, n) {
  const idx = sample(rgba, n);
  const black = topMean(rgba, idx, (r, g, b) => -(r + g + b));
  // Try three primaries first.
  const pr = sub(topMean(rgba, idx, (r, g, b) => r - (g + b) / 2), black);
  const pg = sub(topMean(rgba, idx, (r, g, b) => g - (r + b) / 2), black);
  const pb = sub(topMean(rgba, idx, (r, g, b) => b - (r + g) / 2), black);
  const lr = len(pr), lg = len(pg), lb = len(pb);
  if (lr > 20 && lg > 20 && lb > 20) {
    // Rows of the inverse of [pr pg pb] (columns) via cross products.
    const c0 = cross(pg, pb), c1 = cross(pb, pr), c2 = cross(pr, pg);
    const det = dot(pr, c0);
    // Volume relative to the edge lengths: ~1 for distinct primaries, ~0
    // when two of them are really the same light (green + magenta, or b/w).
    // Measured in the test rig on the code crop: rgb 0.33, gm 0.000, bw 0.001.
    if (Math.abs(det) / (lr * lg * lb) > 0.1) {
      return { mode: "rgb", black, rows: [c1.map((v) => v / det), c0.map((v) => v / det), c2.map((v) => v / det)] };
      // rows[0] = green amount, rows[1] = red amount, rows[2] = blue amount
    }
  }
  // Green + magenta.
  const green = topMean(rgba, idx, (r, g, b) => g - (r + b) / 2);
  const magenta = topMean(rgba, idx, (r, g, b) => (r + b) / 2 - g);
  const a = sub(green, black);
  const b = sub(magenta, black);
  const aa = dot(a, a), bb = dot(b, b), ab = dot(a, b);
  const det = aa * bb - ab * ab;
  if (!(aa > 400 && bb > 400) || det < 0.05 * aa * bb) return null;
  const pa = a.map((_, c) => (bb * a[c] - ab * b[c]) / det);
  const pm = b.map((_, c) => (aa * b[c] - ab * a[c]) / det);
  return { mode: "gm", black, rows: [pa, pm] };
}

function blend(prev, next) {
  if (!prev || prev.mode !== next.mode) return next;
  const mix = (x, y) => x.map((v, i) => 0.7 * v + 0.3 * y[i]);
  return { mode: next.mode, black: mix(prev.black, next.black), rows: next.rows.map((r, k) => mix(prev.rows[k], r)) };
}

/**
 * This worker's grey image. plane 0 = green code (every colour mode),
 * plane 1 = magenta code (gm) or red code (rgb), plane 2 = blue code (rgb only).
 * Returns null when there's nothing for this plane (e.g. plane 2 without rgb).
 */

function makePlane(rgba, n, plane) {
  const measured = calibrate(rgba, n);
  cal = measured ? blend(cal, measured) : null;
  const mode = cal ? cal.mode : "bw";
  if (plane === 2 && mode !== "rgb") return { img: null, mode };
  const out = new Uint8ClampedArray(n * 4);
  if (cal) {
    const [k0, k1, k2] = cal.black;
    const [p0, p1, p2] = cal.rows[plane].map((v) => v * 255);
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      out[o] = out[o + 1] = out[o + 2] = p0 * (rgba[o] - k0) + p1 * (rgba[o + 1] - k1) + p2 * (rgba[o + 2] - k2);
      out[o + 3] = 255;
    }
  } else {
    // Black and white (or nothing on screen yet): plain grey.
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      out[o] = out[o + 1] = out[o + 2] = (rgba[o] + 2 * rgba[o + 1] + rgba[o + 2]) >> 2;
      out[o + 3] = 255;
    }
  }
  return { img: out, mode };
}

self.onmessage = async (e) => {
  const { id, plane, bitmap, rgba: raw, w, h } = e.data;
  try {
    await ready;
    const t0 = performance.now();
    let rgba;
    if (bitmap) {
      if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext("2d", { willReadFrequently: true });
      }
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      rgba = ctx.getImageData(0, 0, w, h).data;
    } else {
      rgba = new Uint8ClampedArray(raw);
    }
    const { img, mode } = makePlane(rgba, w * h, plane);
    const t1 = performance.now();
    if (!img) return self.postMessage({ id, mode, ms: { prep: t1 - t0, decode: 0 } });
    const [code] = await ZXingWASM.readBarcodes(new ImageData(img, w, h), READ);
    const t2 = performance.now();
    const ms = { prep: t1 - t0, decode: t2 - t1 };
    if (!code || !code.isValid) return self.postMessage({ id, mode, ms });
    const bytes = new Uint8Array(code.bytes);
    self.postMessage({ id, mode, ms, bytes, position: code.position }, [bytes.buffer]);
  } catch (err) {
    bitmap?.close?.();
    self.postMessage({ id, error: String(err), ms: { prep: 0, decode: 0 } });
  }
};
