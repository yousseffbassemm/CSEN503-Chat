#!/usr/bin/env node
/**
 * index.js — entry point: `npm start`.
 *
 * Starts the chat server, prints how phones can reach it (LAN URLs + QR code + mDNS name +
 * firewall hints), and installs process-level safety nets so that one misbehaving client
 * (or one unexpected bug) can never take the whole demo down.
 */

import { createChatServer } from './app.js';
import { lanAddresses, printQr, startMdns, firewallHints } from './discovery.js';

const server = createChatServer();
const { config, svc } = server;
const scheme = server.scheme;
const { log } = svc;

// Safety nets: log and keep running. Per-connection errors are already caught in
// Connection.receive(); these only fire for truly unexpected bugs.
process.on('uncaughtException', (err) => {
  svc.metrics.inc('internalErrors');
  log.error('[process] uncaught exception (server keeps running):', err);
});
process.on('unhandledRejection', (err) => {
  svc.metrics.inc('internalErrors');
  log.error('[process] unhandled rejection (server keeps running):', err);
});

let ports;
try {
  ports = await server.start();
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    log.error(
      `Port ${err.port} is already in use. Stop the other process or run: PORT=8081 TCP_PORT=9092 npm start`,
    );
  } else {
    log.error('Failed to start:', err);
  }
  process.exit(1);
}

const ips = lanAddresses();
const primary = ips[0]
  ? `${scheme}://${ips[0].address}:${ports.http}`
  : `${scheme}://localhost:${ports.http}`;
const line = '─'.repeat(64);
console.log(
  `\n${line}\n  CSEN 503 Real-Time Messaging server is up  (DB driver: ${svc.dbDriver})\n${line}`,
);
console.log(`  Phones (same Wi-Fi) → open:  ${primary}`);
for (const a of ips.slice(1))
  console.log(
    `                         or:  ${scheme}://${a.address}:${ports.http}   (${a.iface})`,
  );
if (config.enableMdns)
  console.log(`  mDNS name           →        ${scheme}://${config.mdnsName}.local:${ports.http}`);
console.log(`  Live dashboard      →        ${primary}/dashboard`);
console.log(
  `  Raw TCP (LMP)       →        ${ips[0]?.address ?? 'localhost'}:${ports.tcp}   (npm run cli)`,
);
if (ports.udp) console.log(`  UDP echo (bench)    →        port ${ports.udp}`);
if (scheme === 'https')
  console.log('  HTTPS: self-signed certificate — accept the browser warning once per phone.');
if (ips.length === 0)
  console.log('  ⚠ No LAN IPv4 address found — connect the laptop to Wi-Fi / hotspot first.');
console.log(`${line}\n  Scan with the phone camera:`);
await printQr(primary);
console.log('  Firewall:');
for (const h of firewallHints(ports.http, ports.tcp)) console.log(`   ${h}`);
console.log(
  '  If phones cannot connect: the Wi-Fi may use client/AP isolation → use a phone hotspot.',
);
console.log(line);

const stopMdns = config.enableMdns
  ? await startMdns({ name: config.mdnsName, httpPort: ports.http, tcpPort: ports.tcp, log })
  : () => {};

// Graceful shutdown on Ctrl+C: every client receives BYE, then sockets and DB are closed.
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(
    `\n${signal} received — sending BYE to ${svc.sessions.size} client(s) and shutting down…`,
  );
  stopMdns();
  await server.stop();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
