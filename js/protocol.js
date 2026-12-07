// Huecast wire format: one QR code = one fountain-coded block.
//
//   byte 0      'H' (0x48)              magic
//   byte 1      2                       format version
//   bytes 2-3   session id (u16)        changes every time a new file is sent
//   bytes 4-7   message length (u32)    bytes Wirehair has to rebuild
//   bytes 8-11  block id (u32)          which Wirehair block this is
//   bytes 12-13 block size (u16)        Wirehair's block size for this message
//   bytes 14-   block data
//
// The "message" is [details length u16][details JSON][payload], where the
// details are { name, size, type, sha256, gzip } and the payload is the file,
// gzipped when that makes it at least 10 % smaller (text, documents, code;
// photos and video are left alone). sha256 is of the original file. Wirehair (a fountain code) turns
// it into an endless stream of blocks, and ANY set of about as many blocks as
// the message has (a fraction more) rebuilds it. So a missed QR code never has
// to come round again: the next new one is just as good.

export const MAGIC = 0x48;
export const VERSION = 2;
export const HEADER = 14;

export function packBlock(session, messageLength, blockId, blockSize, data) {
  const out = new Uint8Array(HEADER + data.length);
  const v = new DataView(out.buffer);
  out[0] = MAGIC;
  out[1] = VERSION;
  v.setUint16(2, session);
  v.setUint32(4, messageLength);
  v.setUint32(8, blockId);
  v.setUint16(12, blockSize);
  out.set(data, HEADER);
  return out;
}

/** Returns null for anything that isn't a Huecast block. */
export function parseBlock(bytes) {
  if (!bytes || bytes.length <= HEADER || bytes[0] !== MAGIC || bytes[1] !== VERSION) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const blockSize = v.getUint16(12);
  const data = Uint8Array.from(bytes.subarray(HEADER));
  if (!blockSize || data.length > blockSize) return null;
  return { session: v.getUint16(2), messageLength: v.getUint32(4), blockId: v.getUint32(8), blockSize, data };
}

/** File → the message Wirehair encodes, plus its details. */
export async function buildMessage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = await sha256Hex(bytes);
  // Already-compressed files (JPEG, PNG, MP4, ZIP, DOCX, most PDFs) don't
  // shrink, and gzipping them for nothing delayed the first code (about
  // 0.25 s per 10 MB). Try three 64 KB samples first; only gzip the whole
  // file if they shrink.
  let packed = null;
  if (await worthCompressing(bytes)) packed = await gzip(bytes);
  const useGzip = !!packed && packed.length < 0.9 * bytes.length;
  const payload = useGzip ? packed : bytes;
  const details = new TextEncoder().encode(
    JSON.stringify({ name: file.name, size: bytes.length, type: file.type || "application/octet-stream", sha256, gzip: useGzip }),
  );
  if (details.length > 0xffff) throw new Error("File name too long");
  const message = new Uint8Array(2 + details.length + payload.length);
  new DataView(message.buffer).setUint16(0, details.length);
  message.set(details, 2);
  message.set(payload, 2 + details.length);
  return { message, sha256, size: bytes.length, compressed: useGzip };
}

const SAMPLE = 65536;
async function worthCompressing(bytes) {
  const n = bytes.length;
  if (n <= 3 * SAMPLE) return true; // small: just try the whole file
  const mid = (n >> 1) - (SAMPLE >> 1);
  const sample = new Uint8Array(3 * SAMPLE);
  sample.set(bytes.subarray(0, SAMPLE), 0);
  sample.set(bytes.subarray(mid, mid + SAMPLE), SAMPLE);
  sample.set(bytes.subarray(n - SAMPLE), 2 * SAMPLE);
  // A little looser than the 90 % rule for the whole file, so borderline
  // files still get the full test.
  return (await gzip(sample)).length < 0.95 * sample.length;
}

async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The rebuilt message → { details, file bytes } (unzipped if needed). */
export async function splitMessage(message) {
  const n = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint16(0);
  const details = JSON.parse(new TextDecoder().decode(message.subarray(2, 2 + n)));
  const payload = message.subarray(2 + n);
  return { details, bytes: details.gzip ? await gunzip(payload) : payload };
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
