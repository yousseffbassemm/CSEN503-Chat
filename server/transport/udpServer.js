/**
 * udpServer.js — UDP echo endpoint, used ONLY by the UDP-vs-TCP benchmark (bench/udp-vs-tcp.js).
 *
 * Layer: Transport. Chat itself never uses UDP: UDP gives no delivery, ordering or duplicate
 * guarantees, so we would have to rebuild TCP's reliability (ACKs, retransmission, ordering)
 * ourselves. This endpoint lets us *measure* what UDP would buy (lower latency, no
 * head-of-line blocking) and what it costs (loss under load).
 *
 * Datagram format: any bytes; the server echoes the datagram unchanged to its sender.
 */

import dgram from 'node:dgram';

export function startUdpEchoServer(ctx) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    sock.send(msg, rinfo.port, rinfo.address, (err) => {
      if (err) ctx.log.debug(`[udp] echo failed: ${err.message}`);
    });
  });
  sock.on('error', (err) => ctx.log.error('[udp] error:', err.message));
  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(ctx.config.udpPort, ctx.config.host, () => {
      sock.off('error', reject);
      resolve(sock);
    });
  });
}
