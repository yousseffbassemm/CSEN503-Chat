/**
 * framer.js — reassembles LMP frames from a TCP byte stream (length-prefix framing).
 *
 * Layer: Application on top of Transport. Key idea for the defense: TCP is a *byte stream*,
 * not a message stream. One `data` event may contain half a frame, exactly one frame, or
 * several frames glued together (Nagle, segmentation, receive-buffer coalescing). LMP's fixed
 * 22-byte header carries `payloadLength` at offset 18, so after 22 bytes we know the total
 * frame size (22 + N + 4) and can cut the stream exactly — no delimiters, no escaping.
 *
 * Fatal errors (bad magic, unsupported version, length over the limit) mean we have lost
 * synchronisation with the stream: there is no reliable way to find the next frame boundary,
 * so the caller must send ERROR and close the connection.
 */
import { HEADER_SIZE, inspectHeader } from '../../shared/protocol/binaryCodec.js';

export class LmpFramer {
  constructor() {
    /** @type {Buffer[]} chunks received but not yet consumed */
    this.chunks = [];
    this.buffered = 0;
    /** total frame length once the header has been seen, else 0 */
    this.need = 0;
  }

  /**
   * Feed bytes from the socket; returns every complete frame now available (possibly none).
   * @param {Buffer} chunk
   * @returns {Buffer[]}
   * @throws {import('../../shared/protocol/errors.js').ProtocolError} fatal stream error
   */
  push(chunk) {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    const frames = [];
    for (;;) {
      if (this.need === 0) {
        if (this.buffered < HEADER_SIZE) break; // wait for the full header
        const head = this.peek(HEADER_SIZE);
        this.need = inspectHeader(
          head,
          new DataView(head.buffer, head.byteOffset, head.byteLength),
        );
      }
      if (this.buffered < this.need) break; // wait for the rest of the frame
      frames.push(this.take(this.need));
      this.need = 0;
    }
    return frames;
  }

  /** Copy of the first n buffered bytes without consuming them. */
  peek(n) {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    return Buffer.concat(this.chunks, this.buffered).subarray(0, n);
  }

  /** Remove and return the first n buffered bytes as one Buffer. */
  take(n) {
    let out;
    if (this.chunks[0].length >= n) {
      out = this.chunks[0].subarray(0, n); // fast path: frame lies inside one chunk
    } else {
      const all = Buffer.concat(this.chunks, this.buffered);
      out = all.subarray(0, n);
      this.chunks = [all];
    }
    const rest = this.chunks[0].subarray(n);
    this.chunks[0] = rest;
    if (rest.length === 0) this.chunks.shift();
    this.buffered -= n;
    return out;
  }
}
