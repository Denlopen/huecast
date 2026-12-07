# Huecast

> **Team submission and live site: [github.com/mannnfiqq/huecast](https://github.com/mannnfiqq/huecast) · <https://mannnfiqq.github.io/huecast/>.** This copy is the author's mirror and may lag behind.

**Send a file through light, two QR codes at a time.**

Live: <https://mannnfiqq.github.io/huecast/>. Open **Send** on a computer and **Receive** on a phone.

Huecast shows a file as a looping stream of QR codes. In **green + magenta** mode, every frame carries two codes at once: one drawn in the screen's green light, the other in its red + blue (magenta) light. The phone camera pulls the two colours apart and reads both codes. There's no network, no app and no pairing, and the file is checked with SHA-256 when it arrives.

## How it works

- **Text:** instead of a file, you can type or paste text on the Send page (Ctrl+Enter sends). It travels as `text.txt` through the same path, gzip, fountain code and SHA-256 check included, and the phone shows it on screen with a **Copy text** button (up to 1 MB; longer text is still saved as a file).
- **Sender** (`send.html`, `js/send.js`): gzips the file if that makes it at least 10 % smaller, puts the file's name, size and SHA-256 in front of its bytes, then feeds the result to **Wirehair**, a fountain code. Wirehair produces an endless stream of blocks, and the sender draws each block as a QR code on a canvas, two per frame. Codes use one fixed QR version and a fixed mask pattern (0.36 ms per code instead of 7.5 ms). Every code is new, so a missed code never has to come round again: *any* set of about as many codes as the file has blocks rebuilds it. The white border can be dimmed to 50 %, because full white makes phone cameras overexpose.
- **Receiver** (`receive.html`, `js/receive.js`):
  1. **Measure the colours.** On every frame, the receiver finds what the camera sees as black, as "green" and as "magenta", because real cameras mix the colours.
  2. **Separate the codes.** For each pixel it works out how much of the green code's light and how much of the magenta code's light add up to the colour seen (least squares: three colour readings, two unknowns). The result is one grey image per code.
  3. **Read both codes.** Steps 1–3 run in two Web Workers, one per code, in parallel; the page only cuts out the camera crop (about 6 ms). The workers read the codes with ZXing. Once a code is found, only the area around it is searched.
  4. **Rebuild and check.** Each block goes to Wirehair. As soon as it has enough blocks, the file is rebuilt and its SHA-256 checked.
- **Black-and-white mode** is there for comparison, and as a fallback in difficult lighting. The receiver handles both modes without any setting.

## Measured so far (simulated camera)

A 47 KB file, 500 bytes per code, 10 fps. The test camera adds colour bleed and blur.

| Mode | Time | Speed | Codes used / blocks needed |
|---|---|---|---|
| green + magenta | 7.1 s | 6.4 KB/s | 97 / 97 |
| black and white | 13.8 s | 3.3 KB/s | 97 / 97 |
| green + magenta, before Wirehair (chunks repeating in a loop) | 15–24 s | 1.9–3.0 KB/s | — |
| green + magenta, the same 47 KB **text** file with gzip (→ 9.6 KB) | **0.8 s** | 55.8 KB/s | 20 / 20 |

Per frame on the receiving page: 6 ms of work on the page, then 7–8 ms colour separation and 3 ms reading in each worker, in parallel. The test rig itself can only supply about 7–17 frames a second, so its KB/s are relative only.

### Real phone (laptop screen → phone camera)

| File | Mode | Code size | fps | Best time | Air speed | Notes |
|---|---|---|---|---|---|---|
| 236 KB PNG screenshot (doesn't compress) | green + magenta | 1000 B | 20 | **10.2 s** | **23.4 KB/s** | 5 runs: 10.2–18.7 s, all SHA-256 verified, 246/246 codes |
| 88 KB HTML (gzips to ~30 KB) | green + magenta | 1000 B | 15 | 1.0 s | ~31 KB/s | 13 runs at 500–1000 B, all verified |

| **1.29 MB JPEG photo** (receiver v9: per-frame scheduling, 2 worker pairs) | green + magenta | 1000 B | 20 | **46.1 s** | **29.1 KB/s** | 2 runs: 46.1 and 52.9 s, both verified, 1371/1371 codes (~30 codes/s, up from ~24 before v9) |
| **851 KB JPEG photo** (receiver v11) | **red + green + blue** (3 codes per frame) | 1000 B | 20 | **24.9 s** | **34.7 KB/s** | 2 runs: 24.9 and 38.2 s, both verified, 885/885 codes (~36 codes/s) |
| 236 KB PNG screenshot | black and white | 1000 B | same as above | 16.3 s | 14.8 KB/s | 3 runs: 16.3–25.6 s, all verified, 246/246 codes |

**Best so far: RGB, 34.7 KB/s** (vs 29.1 KB/s for green + magenta and 14.8 KB/s for black and white on this phone). Only 2 RGB runs, with a wide spread (24.9–38.2 s), and a different photo from the other rows, so treat it as a first result.

**Green + magenta vs black and white, same file, same phone:** best run 10.2 s vs 16.3 s (**1.6× faster**), median 11.4 s vs 19.5 s (**1.7× faster**). Two codes per frame would be 2× at most; the phone checks 18–20 frames a second in colour (22–24 in black and white, which needs less work per frame), which is where the rest goes. Small sample (5 + 3 runs), handheld.

## Run it locally

Any static file server works, for example:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000/>. The camera needs HTTPS or `localhost`.

## Libraries

| Library | Used for | Licence |
|---|---|---|
| [Nayuki QR Code generator](https://github.com/nayuki/QR-Code-generator) 1.8.0 (`nayuki-qr-code-generator`) | drawing QR codes | MIT |
| [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) 3.1.8 (ZXing C++ compiled to WebAssembly) | reading QR codes | MIT (wrapper); ZXing C++ is Apache-2.0 |
| [wirehair-wasm](https://github.com/kig/wirehair-wasm) 1.0.5 ([Wirehair](https://github.com/catid/wirehair) compiled to WebAssembly) | fountain code: any ~N codes rebuild an N-block file | MIT (wrapper); Wirehair is BSD-3-Clause |

All three are vendored in `vendor/` so the app works offline. Everything else is plain browser APIs: camera, canvas, Web Workers, Web Crypto and CompressionStream (gzip).

## Background and disclosure

- The colour-channel idea, and the lessons about it (calibrate on every frame, dim the white border, keep one large code rather than a grid), come from the author's own earlier experiments. On a real phone, three colours (RGB) turned out fastest, with green + magenta as the more robust fallback.
- Huecast is a fresh implementation written during the ILMUcode: Jom Bina Hackathon build week (1–8 Dec 2026), with its own file format and colour calibration.
- **AI assistance:** Code written with an AI coding assistant under our direction; the idea, decisions and all real-phone testing are by our team.

## Licence

MIT, see `LICENSE`.
