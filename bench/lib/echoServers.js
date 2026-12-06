#!/usr/bin/env node
/**
 * echoServers.js — TCP and UDP echo servers for the UDP-vs-TCP benchmark (own process).
 * TCP: length-prefixed messages ([u32 length][bytes]) echoed back, Nagle disabled.
 * UDP: each datagram echoed back to its sender.
 * Prints {"tcp": port, "udp": port} on stdout when ready. Usage: node echoServers.js [host]
 */
import net from 'node:net';
import dgram from 'node:dgram';

const host = process.argv[2] ?? '127.0.0.1';
const tcp = net.createServer((s) => {
  s.setNoDelay(true);
  s.on('data', (d) => s.write(d)); // byte stream in → same byte stream out (framing preserved)
  s.on('error', () => {});
});
const udp = dgram.createSocket('udp4');
udp.on('message', (m, r) => udp.send(m, r.port, r.address));
await new Promise((r) => tcp.listen(Number(process.env.ECHO_TCP_PORT ?? 0), host, r));
await new Promise((r) => udp.bind(Number(process.env.ECHO_UDP_PORT ?? 0), host, r));
console.log(JSON.stringify({ tcp: tcp.address().port, udp: udp.address().port }));
