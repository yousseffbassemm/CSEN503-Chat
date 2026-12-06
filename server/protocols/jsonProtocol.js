/**
 * jsonProtocol.js — server adapter for Protocol A (JSON-WS).
 *
 * Layer: Application. Wraps the shared codec (shared/protocol/jsonCodec.js) with the bits that
 * depend on Node/ws: text-vs-binary frame check and byte accounting for metrics.
 */
import * as codec from '../../shared/protocol/jsonCodec.js';
import { ErrorCode, ProtocolError } from '../../shared/protocol/errors.js';

export const jsonProtocol = {
  key: 'json',
  subprotocol: 'json.v1',
  name: codec.name,
  binary: false,
  /** @returns {string} */
  encode: (frame) => codec.encode(frame),
  /**
   * @param {Buffer|string} data raw WebSocket message
   * @param {boolean} isBinary ws's frame opcode flag
   */
  decode(data, isBinary) {
    if (isBinary)
      throw new ProtocolError(ErrorCode.BAD_FRAME, 'JSON-WS expects text frames, got binary');
    return codec.decode(typeof data === 'string' ? data : data.toString('utf8'));
  },
  byteLength: (encoded) => Buffer.byteLength(encoded, 'utf8'),
};
