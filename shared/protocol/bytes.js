/**
 * bytes.js — tiny byte helpers shared by the server (Node) and the browser client.
 *
 * Layer: Application (encoding utilities used by both protocol codecs).
 * Why it exists: the binary protocol (LMP) carries raw bytes, while the JSON protocol must
 * carry the same bytes as base64 text. Node has `Buffer`, browsers have `atob/btoa`; this
 * module hides the difference so the codecs run unchanged on both sides.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true }); // fatal: reject invalid UTF-8 instead of silently replacing

/** Encode a JS string as UTF-8 bytes. */
export function utf8Encode(str) {
  return encoder.encode(str);
}

/** Decode UTF-8 bytes to a JS string. Throws TypeError on malformed UTF-8. */
export function utf8Decode(bytes) {
  return decoder.decode(bytes);
}

/** Number of bytes `str` occupies in UTF-8 (without allocating when the string is ASCII-short). */
export function utf8Length(str) {
  let len = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) len += 1;
    else if (c < 0x800) len += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      len += 4; // surrogate pair → one 4-byte code point
      i++;
    } else len += 3;
  }
  return len;
}

const hasBuffer = typeof globalThis.Buffer === 'function';
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Bytes → standard base64 string. */
export function toBase64(bytes) {
  if (hasBuffer)
    return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** Standard base64 string → bytes. Throws on invalid input (strict: we validate wire data). */
export function fromBase64(str) {
  if (typeof str !== 'string' || str.length % 4 !== 0 || !B64_RE.test(str)) {
    throw new TypeError('invalid base64');
  }
  if (hasBuffer) return new Uint8Array(globalThis.Buffer.from(str, 'base64'));
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Decoded byte length of a base64 string without decoding it. */
export function base64DecodedLength(str) {
  const pad = str.endsWith('==') ? 2 : str.endsWith('=') ? 1 : 0;
  return (str.length / 4) * 3 - pad;
}

/** Concatenate several Uint8Arrays into one. */
export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
