/**
 * wsServer.js — WebSocket listener (RFC 6455) for phones and the web client.
 *
 * Layer: Transport (TCP underneath; WebSocket adds message framing, masking and a standard
 * HTTP upgrade so browsers can open a persistent full-duplex socket — browsers cannot open
 * raw TCP sockets). Grading items: multiple simultaneous connections, graceful close handling.
 *
 * Protocol selection happens in the upgrade handshake via `Sec-WebSocket-Protocol`:
 *   json.v1 → Protocol A (text frames), lmp.v1 → Protocol B (binary frames).
 */

import { WebSocketServer } from 'ws';
import { Connection } from './connection.js';
import { PROTOCOLS, DEFAULT_PROTOCOL, negotiate } from '../protocols/index.js';

/** A Connection backed by a `ws` WebSocket. */
export class WsConnection extends Connection {
  /** @param {import('ws').WebSocket} ws */
  constructor(ws, protocol, remoteAddress, ctx) {
    super({ transport: 'ws', protocol, remoteAddress, ctx });
    this.ws = ws;
    this.wsAlive = true; // flipped by protocol-level pong frames
  }
  _write(encoded) {
    // The callback swallows async write errors (peer vanished); 'close' will clean up.
    this.ws.send(encoded, { binary: this.protocol.binary }, (err) => {
      if (err) this.ctx.metrics.inc('socketErrors');
    });
  }
  _bufferedAmount() {
    return this.ws.bufferedAmount;
  }
  _end(reason) {
    this.ws.close(1000, reason.slice(0, 120));
  }
  _destroy() {
    this.ws.terminate();
  }
  _transportPing() {
    // RFC 6455 ping control frame: keeps NAT/AP mappings warm; browsers auto-reply with pong.
    if (!this.wsAlive) {
      this.ctx.metrics.inc('heartbeatTimeouts');
      this.terminate('no WebSocket pong');
      return;
    }
    this.wsAlive = false;
    this.ws.ping();
  }
}

/**
 * Attach a WebSocket endpoint at `/ws` to an existing HTTP server.
 * @param {import('node:http').Server} httpServer
 * @param {object} ctx server context (config, metrics, log, acceptConnection)
 */
export function attachWebSocketServer(httpServer, ctx) {
  const wss = new WebSocketServer({
    noServer: true,
    // Hard ceiling enforced by ws before buffering; our codecs enforce the exact protocol
    // limit and answer with an ERROR frame (TOO_LARGE) for anything between the two.
    maxPayload: ctx.config.maxFramePayload * 2,
    perMessageDeflate: false, // keep latency/CPU predictable and byte counts honest
    handleProtocols: (offered) => negotiate(offered) || false,
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    socket.on('error', () => {}); // errors during the handshake must not crash the process
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const protocol = PROTOCOLS[ws.protocol] || DEFAULT_PROTOCOL;
    const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const conn = new WsConnection(ws, protocol, remote, ctx);
    req.socket.setNoDelay(true); // disable Nagle: chat frames are tiny and latency-sensitive

    ws.on('pong', () => {
      conn.wsAlive = true;
      conn.lastFrameAt = Date.now();
    });
    ws.on('message', (data, isBinary) => conn.receive(data, isBinary));
    ws.on('error', (err) => {
      ctx.metrics.inc('socketErrors');
      ctx.log.debug(`[ws ${conn.id}] socket error: ${err.code || err.message}`);
    });
    ws.on('close', (code, reason) => conn.handleClosed(`ws close ${code} ${reason || ''}`.trim()));

    ctx.acceptConnection(conn);
  });

  return wss;
}
