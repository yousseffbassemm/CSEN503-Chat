#!/usr/bin/env node
/**
 * soak.js — long-running stability test (default 10 minutes).
 *
 * Starts a real server process, runs 30 simulated phones (mixed JSON-WS / LMP-WS / LMP-TCP)
 * chatting in direct chats plus one group, kills a random phone every 3 s (no BYE — like
 * airplane mode) and brings it back ~2 s later. At the end verifies exactly-once delivery for
 * every client and reports server memory over time (a growing RSS would indicate a leak).
 * Usage: npm run soak -- [--minutes 10] [--clients 30]
 */
import { startServerProcess } from '../bench/lib/serverProc.js';
import { writeResult } from '../bench/lib/output.js';
import { runLoad } from './lib/loadgen.js';

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const minutes = opt('minutes', 10);
const clients = opt('clients', 30);

const srv = await startServerProcess();
const mem = [];
const sampler = setInterval(async () => {
  try {
    const m = await srv.metrics();
    mem.push({
      t: m.uptimeSec,
      rssMB: m.process.rssMB,
      heapMB: m.process.heapUsedMB,
      conns: m.connections.active,
    });
  } catch {}
}, 10000);
console.log(`[soak] ${clients} clients, ${minutes} min, chaos: kill a random client every 3 s`);
const progress = setInterval(() => {
  const last = mem[mem.length - 1];
  if (last)
    console.log(`  t=${last.t}s conns=${last.conns} rss=${last.rssMB}MB heap=${last.heapMB}MB`);
}, 60000);
const t0 = Date.now();
const [pairs, group] = await Promise.all([
  runLoad({
    httpPort: srv.ports.http,
    tcpPort: srv.ports.tcp,
    clients,
    rate: 1,
    durationMs: minutes * 60000,
    protocolMix: ['json', 'lmp', 'lmp-tcp'],
    topology: 'pairs',
    chaos: { intervalMs: 3000, downMs: 2000 },
    prefix: 'soakp',
    drainMs: 60000,
  }),
  runLoad({
    httpPort: srv.ports.http,
    tcpPort: srv.ports.tcp,
    clients: 6,
    rate: 0.5,
    durationMs: minutes * 60000,
    protocolMix: ['json', 'lmp', 'lmp-tcp'],
    topology: 'group',
    chaos: { intervalMs: 7000, downMs: 2000 },
    prefix: 'soakg',
    drainMs: 60000,
  }),
]);
clearInterval(sampler);
clearInterval(progress);
const final = await srv.metrics();
await srv.stop();
const ok = pairs.ok && group.ok && final.counters.internalErrors === 0;
const summary = {
  minutes,
  wallSec: Math.round((Date.now() - t0) / 1000),
  ok,
  pairs,
  group,
  server: {
    internalErrors: final.counters.internalErrors,
    duplicatesRejected: final.counters.duplicatesRejected,
    retransmitsReceived: final.counters.retransmitsReceived,
    syncMessagesReplayed: final.counters.syncMessagesReplayed,
    reconnects: final.counters.reconnects,
    socketErrors: final.counters.socketErrors,
    processing: final.latency.processingMs,
    rssStartMB: mem[0]?.rssMB,
    rssEndMB: mem[mem.length - 1]?.rssMB,
    rssMaxMB: Math.max(...mem.map((m) => m.rssMB)),
  },
  memory: mem,
};
writeResult('soak', summary);
console.log(
  `[soak] pairs: sent ${pairs.sent}, missing ${pairs.missing}, extra ${pairs.extra}, kills ${pairs.kills} | group: sent ${group.sent}, missing ${group.missing}, extra ${group.extra}, kills ${group.kills}`,
);
console.log(
  `[soak] server: internal errors ${summary.server.internalErrors}, dup rejected ${summary.server.duplicatesRejected}, replayed by sync ${summary.server.syncMessagesReplayed}, RSS ${summary.server.rssStartMB} → ${summary.server.rssEndMB} MB (max ${summary.server.rssMaxMB})`,
);
console.log(ok ? '✓ SOAK PASS' : '✗ SOAK FAIL');
process.exit(ok ? 0 : 1);
