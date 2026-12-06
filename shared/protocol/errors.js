/**
 * errors.js — protocol error codes shared by both application-layer protocols.
 *
 * Layer: Application. Grading item: "correct message encapsulation with no errors" — every
 * malformed or illegal frame is answered with an ERROR frame carrying one of these codes,
 * instead of crashing the server or silently dropping data.
 */

/** Numeric codes are what LMP puts on the wire (u16); JSON-WS sends both code and name. */
export const ErrorCode = Object.freeze({
  BAD_FRAME: 1, // unparsable frame / bad envelope
  UNSUPPORTED_VERSION: 2, // protocol version we do not speak
  UNKNOWN_TYPE: 3, // message type not in the registry
  VALIDATION: 4, // payload fails the schema (missing/extra/ill-typed field)
  TOO_LARGE: 5, // frame or field exceeds the size limit
  BAD_CRC: 6, // LMP CRC32 mismatch
  BAD_MAGIC: 7, // LMP magic bytes wrong (not an LMP stream)
  NOT_AUTHENTICATED: 8, // frame needs a session but the connection has none
  AUTH_FAILED: 9, // wrong credentials / expired token
  FORBIDDEN: 10, // authenticated but not allowed (e.g. not a member)
  NOT_FOUND: 11, // unknown conversation/user
  CONFLICT: 12, // e.g. username already taken
  UNSUPPORTED_FLAG: 13, // LMP flag we do not implement (compressed/fragment)
  WRONG_DIRECTION: 14, // a server→client type sent by a client
  INTERNAL: 15, // unexpected server error (bug) — connection survives
});

export const ErrorName = Object.freeze(
  Object.fromEntries(Object.entries(ErrorCode).map(([k, v]) => [v, k])),
);

/** Error thrown by codecs/validators; the transport turns it into an ERROR frame. */
export class ProtocolError extends Error {
  /**
   * @param {number} code one of ErrorCode
   * @param {string} message human-readable detail
   * @param {{fatal?: boolean, refId?: number}} [opts] fatal → close the connection after replying
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.codeName = ErrorName[code] || 'UNKNOWN';
    this.fatal = Boolean(opts.fatal);
    this.refId = opts.refId;
  }
}
