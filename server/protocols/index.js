/**
 * index.js — protocol registry and negotiation.
 *
 * Layer: Application. Both protocols decode into the same internal frame object
 * ({type, id, ts, payload}), so after this point the server is protocol-agnostic.
 *
 * Negotiation over WebSocket uses the standard RFC 6455 subprotocol handshake: the client
 * offers `Sec-WebSocket-Protocol: lmp.v1` (or json.v1) and the server echoes the one it picked.
 * The raw TCP port always speaks LMP (identified by its magic bytes).
 */
import { jsonProtocol } from './jsonProtocol.js';
import { binaryProtocol } from './binaryProtocol.js';

/** subprotocol name → protocol adapter */
export const PROTOCOLS = {
  [jsonProtocol.subprotocol]: jsonProtocol,
  [binaryProtocol.subprotocol]: binaryProtocol,
};

/** Used when a WebSocket client offers no subprotocol (e.g. a quick test with wscat). */
export const DEFAULT_PROTOCOL = jsonProtocol;

/**
 * Pick the first subprotocol we support from the client's offer (client preference order).
 * @param {Set<string>} offered
 * @returns {string|false} chosen subprotocol, or false if none is supported
 */
export function negotiate(offered) {
  for (const p of offered) if (PROTOCOLS[p]) return p;
  return false;
}

export { jsonProtocol, binaryProtocol };
