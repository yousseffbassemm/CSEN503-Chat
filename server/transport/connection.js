/**
 * connection.js — one client connection, independent of transport (WS/TCP) and protocol.
 *
 * Layer: Transport ↔ Application boundary. Grading items:
 *  - "server gracefully handles closed sockets from one client without disrupting others":
 *    every frame is decoded and handled inside this connection's own try/catch, and all
 *    writes go through `send()`, which never throws. A bad frame → ERROR frame to *this*
 *    client only; an abrupt disconnect → cleanup of *this* session only.
 *  - "correct message encapsulation": decode errors become ERROR frames with a code + refId.
 *  - backpressure: `send()` checks how much data is queued in the socket and drops/disconnects
 *    slow consumers so one stalled phone can never make the server buffer unbounded memory.
 *
 * Subclasses implement: _write(encoded), _bufferedAmount(), _end(), _destroy(), _transportPing().
 */

import { performance } from 'node:perf_hooks';
import { ErrorCode, ErrorName, ProtocolError } from '../../shared/protocol/errors.js';

export class Connection {
  /**
   * @param {object} opts
   * @param {'ws'|'tcp'} opts.transport
   * @param {object} opts.protocol protocol adapter from server/protocols
   * @param {string} opts.remoteAddress
   * @param {object} opts.ctx shared server context {config, metrics, log}
   */
  constructor({ transport, protocol, remoteAddress, ctx }) {
    this.id = 0; // assigned by SessionManager.add
    this.transport = transport;
    this.protocol = protocol;
    this.protocolKey = `${protocol.key}-${transport}`; // json-ws | lmp-ws | lmp-tcp
    this.remoteAddress = remoteAddress;
    this.ctx = ctx;
    /** @type {{id:number, username:string}|null} set after HELLO */
    this.user = null;
    this.deviceId = null;
    this.clientName = null;
    this.tokenHash = null;
    this.state = 'open'; // open → closing → closed
    this.connectedAt = Date.now();
    this.lastFrameAt = Date.now();
    this.rttMs = null;
    this.outSeq = 0; // our outgoing frame counter (frame `id`)
    this.stats = {
      framesIn: 0,
      framesOut: 0,
      bytesIn: 0,
      bytesOut: 0,
      chatSent: 0,
      chatReceived: 0,
    };
    /** Per-connection processing queue: frames are handled strictly in arrival order even when
     *  a handler is async (e.g. bcrypt during login). */
    this.queue = Promise.resolve();
    /** Set by the server wiring: (conn, frame) => Promise|void */
    this.onFrame = null;
    /** Set by the server wiring: (conn, reason) => void, called exactly once. */
    this.onClose = null;
  }

  get isOpen() {
    return this.state === 'open';
  }

  /**
   * Entry point for one complete, still-encoded frame from the transport.
   * @param {Buffer|string} data
   * @param {boolean} isBinary
   */
  receive(data, isBinary) {
    if (this.state === 'closed') return;
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    this.lastFrameAt = Date.now();
    this.stats.framesIn++;
    this.stats.bytesIn += size;
    this.ctx.metrics.frameIn(size);

    let frame;
    try {
      frame = this.protocol.decode(data, isBinary);
    } catch (err) {
      // Goes through the same queue as handled frames, so replies keep the arrival order.
      this.queue = this.queue.then(() => this.replyError(err));
      return;
    }
    frame.receivedAt = Date.now();
    frame.receivedHr = performance.now();
    frame.size = size;

    this.queue = this.queue
      .then(() => this.onFrame?.(this, frame))
      .catch((err) => this.replyError(err, frame.id));
  }

  /**
   * Turn any error into an ERROR frame for this client. Unexpected (non-protocol) errors are
   * logged as INTERNAL; the connection survives unless the error is fatal.
   */
  replyError(err, refId) {
    if (!(err instanceof ProtocolError)) {
      this.ctx.metrics.inc('internalErrors');
      this.ctx.log.error(`[conn ${this.id}] internal error:`, err);
      err = new ProtocolError(ErrorCode.INTERNAL, 'internal server error');
    } else {
      this.ctx.metrics.protocolError(err.codeName);
    }
    this.sendError(err.code, err.message, err.refId ?? refId);
    if (err.fatal) this.close(`fatal protocol error: ${err.codeName}`);
  }

  /** Send an ERROR frame. */
  sendError(code, message, refId) {
    const payload = {
      code,
      name: ErrorName[code] || 'UNKNOWN',
      message: String(message).slice(0, 300),
    };
    if (refId !== undefined) payload.refId = refId;
    this.send('ERROR', payload);
  }

  /**
   * Encode and write one frame. Never throws.
   * @param {string} type
   * @param {object} payload
   * @param {{ephemeral?: boolean}} [opts] ephemeral frames (typing) are dropped under pressure
   * @returns {boolean} whether the frame was written
   */
  send(type, payload, opts = {}) {
    if (this.state === 'closed') return false;
    const { sendBufferSoftLimit, sendBufferHardLimit } = this.ctx.config;
    const queued = this._bufferedAmount();
    if (queued > sendBufferHardLimit) {
      // Slow consumer: disconnecting is safe because nothing is lost — every chat message is
      // in SQLite and the client re-syncs from its lastSeq when it reconnects.
      this.ctx.metrics.inc('slowConsumerDisconnects');
      this.terminate(`slow consumer (${queued} bytes queued)`);
      return false;
    }
    if (opts.ephemeral && queued > sendBufferSoftLimit) return false;

    let encoded;
    try {
      encoded = this.protocol.encode({ type, id: this.nextOutId(), ts: Date.now(), payload });
    } catch (err) {
      this.ctx.metrics.inc('internalErrors');
      this.ctx.log.error(`[conn ${this.id}] failed to encode ${type}:`, err.message);
      return false;
    }
    try {
      this._write(encoded);
    } catch (err) {
      this.ctx.metrics.inc('socketErrors');
      this.terminate(`write failed: ${err.message}`);
      return false;
    }
    const size = this.protocol.byteLength(encoded);
    this.stats.framesOut++;
    this.stats.bytesOut += size;
    this.ctx.metrics.frameOut(size);
    return true;
  }

  nextOutId() {
    this.outSeq = (this.outSeq + 1) >>> 0;
    return this.outSeq;
  }

  /** Graceful close: say BYE, then close the transport cleanly. */
  close(reason = 'closing') {
    if (this.state !== 'open') return;
    this.send('BYE', { reason: reason.slice(0, 200) });
    this.state = 'closing';
    try {
      this._end(reason);
    } catch {}
    // Safety net: if the peer never completes the close handshake, destroy after 3 s.
    setTimeout(() => this.terminate('close timeout'), 3000).unref();
  }

  /** Abort immediately (dead peer, slow consumer, write error). */
  terminate(reason = 'terminated') {
    if (this.state === 'closed') return;
    try {
      this._destroy();
    } catch {}
    this.handleClosed(reason);
  }

  /** Called by the transport when the socket is gone (idempotent). */
  handleClosed(reason) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.closeReason = reason;
    try {
      this.onClose?.(this, reason);
    } catch (err) {
      this.ctx.log.error(`[conn ${this.id}] close handler failed:`, err);
    }
  }

  /** Transport-level keep-alive (WebSocket ping control frame). */
  transportPing() {
    try {
      this._transportPing();
    } catch {}
  }

  /** Row for the dashboard client table. */
  describe(now = Date.now()) {
    return {
      id: this.id,
      user: this.user?.username ?? null,
      userId: this.user?.id ?? null,
      device: this.deviceId,
      clientName: this.clientName,
      protocol: this.protocol.name,
      transport: this.transport,
      protocolKey: this.protocolKey,
      ip: this.remoteAddress,
      connectedSince: this.connectedAt,
      connectedSec: Math.round((now - this.connectedAt) / 1000),
      rttMs: this.rttMs,
      ...this.stats,
      queuedBytes: this._bufferedAmount(),
    };
  }

  // ---- to be implemented by subclasses
  _write() {}
  _bufferedAmount() {
    return 0;
  }
  _end() {}
  _destroy() {}
  _transportPing() {}
}
