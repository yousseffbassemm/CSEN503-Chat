/**
 * binaryProtocol.js — server adapter for Protocol B (LMP binary).
 *
 * Layer: Application. Wraps shared/protocol/binaryCodec.js. The same adapter is used for LMP
 * over WebSocket binary frames (phones) and over raw TCP (after framer.js has cut the byte
 * stream into frames).
 */
import * as codec from '../../shared/protocol/binaryCodec.js';
import { ErrorCode, ProtocolError } from '../../shared/protocol/errors.js';

export const binaryProtocol = {
  key: 'lmp',
  subprotocol: 'lmp.v1',
  name: codec.name,
  binary: true,
  /** @returns {Buffer} */
  encode(frame) {
    const u8 = codec.encode(frame);
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength); // zero-copy view
  },
  /**
   * @param {Buffer} data one complete LMP frame
   * @param {boolean} isBinary
   */
  decode(data, isBinary = true) {
    if (!isBinary)
      throw new ProtocolError(ErrorCode.BAD_FRAME, 'LMP expects binary frames, got text');
    return codec.decode(data);
  },
  byteLength: (encoded) => encoded.length,
};
