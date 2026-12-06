/**
 * tcpServer.js — raw TCP listener speaking LMP (Protocol B) for the CLI / native clients.
 *
 * Layer: Transport. Shows sockets without WebSocket's help: we receive an unframed byte
 * stream and must cut it into frames ourselves (framer.js). Grading items: multiple
 * simultaneous connections, graceful handling of closed sockets (ECONNRESET, half-open).
 */

import net from 'node:net';
import { Connection } from './connection.js';
import { binaryProtocol } from '../protocols/index.js';
import { LmpFramer } from '../protocols/framer.js';

/** A Connection backed by a plain TCP socket. */
export class TcpConnection extends Connection {
  /** @param {net.Socket} socket */
  constructor(socket, ctx) {
    super({
      transport: 'tcp',
      protocol: binaryProtocol,
      remoteAddress: (socket.remoteAddress || '').replace(/^::ffff:/, ''),
      ctx,
    });
    this.socket = socket;
    this.framer = new LmpFramer();
  }
  _write(encoded) {
    // write() returning false means the kernel buffer is full; Node queues the rest in
    // user space (socket.writableLength), which send() checks for backpressure.
    this.socket.write(encoded);
  }
  _bufferedAmount() {
    return this.socket.writableLength;
  }
  _end() {
    this.socket.end(); // FIN after queued data is flushed
  }
  _destroy() {
    this.socket.destroy();
  }
  _transportPing() {} // app-level PING (heartbeat.js) + TCP keep-alive cover raw TCP
}

/**
 * Start the raw TCP listener.
 * @param {object} ctx server context
 * @returns {Promise<net.Server>}
 */
export function startTcpServer(ctx) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true); // send small frames immediately (no Nagle delay)
    socket.setKeepAlive(true, 30000); // OS-level probe for half-open peers
    const conn = new TcpConnection(socket, ctx);

    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = conn.framer.push(chunk);
      } catch (err) {
        conn.replyError(err); // fatal framing error → ERROR + close (stream desynchronised)
        return;
      }
      for (const f of frames) conn.receive(f, true);
    });
    socket.on('error', (err) => {
      ctx.metrics.inc('socketErrors');
      ctx.log.debug(`[tcp ${conn.id}] socket error: ${err.code || err.message}`);
    });
    socket.on('close', (hadError) => conn.handleClosed(hadError ? 'tcp error close' : 'tcp close'));
    socket.on('end', () => socket.end()); // peer half-closed → finish our side too

    ctx.acceptConnection(conn);
  });
  server.on('error', (err) => ctx.log.error('[tcp] server error:', err.message));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(ctx.config.tcpPort, ctx.config.host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
