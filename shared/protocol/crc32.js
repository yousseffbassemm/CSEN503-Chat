/**
 * crc32.js — CRC-32 (IEEE 802.3 polynomial 0xEDB88320, reflected), table driven.
 *
 * Layer: Application (integrity check of LMP binary frames).
 * Why: TCP's 16-bit ones'-complement checksum is weak (it misses e.g. swapped 16-bit words) and
 * it only covers a single segment in transit. Our CRC covers the whole reassembled application
 * frame end-to-end, so it also catches bugs in our own framing/reassembly and corruption in
 * proxies/middleboxes or memory. Same algorithm as zlib/PNG/Ethernet, so values are easy to
 * cross-check (crc32("123456789") === 0xCBF43926).
 */

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/**
 * Compute CRC-32 of bytes[start, end).
 * @param {Uint8Array} bytes
 * @param {number} [start=0]
 * @param {number} [end=bytes.length]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(bytes, start = 0, end = bytes.length) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
