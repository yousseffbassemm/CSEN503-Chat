/**
 * Benchmark 1 — end-to-end message latency (sender SEND → recipient DELIVER) and RTT.
 *
 * All clients run on this machine, so sender and recipient share one clock and the
 * end-to-end latency is measured exactly (performance.now()). Messages are sent one at a time
 * (next one after the previous was delivered) so we measure latency, not queuing.
 * Phones on Wi-Fi add the radio RTT on top: see the network-conditions benchmark.
 */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { ChatClient } from '../tools/lib/nodeClient.js';
import { startServerProcess } from './lib/serverProc.js';
import { summarize } from './lib/stats.js';
import { writeResult, writeFigure } from './lib/output.js';
import { barChart } from './lib/svg.js';

const N = Number(process.env.BENCH_N ?? 500);
const KINDS = [
  { key: 'json-ws', protocol: 'json', transport: 'ws', label: 'JSON-WS' },
  { key: 'lmp-ws', protocol: 'lmp', transport: 'ws', label: 'LMP / WS' },
  { key: 'lmp-tcp', protocol: 'lmp', transport: 'tcp', label: 'LMP / TCP' },
];

export async function run() {
  console.log(`[latency] ${N} messages per protocol`);
  const srv = await startServerProcess();
  const results = [];
  try {
    for (const k of KINDS) {
      const mk = async (name) => {
        const c = new ChatClient({
          httpPort: srv.ports.http,
          tcpPort: srv.ports.tcp,
          protocol: k.protocol,
          transport: k.transport,
        });
        await c.connect();
        await c.signIn(`${name}_${k.key.replace('-', '_')}`, 'benchpass');
        return c;
      };
      const a = await mk('lat_a');
      const b = await mk('lat_b');
      const conv = await a.openDirect(b.user.id);
      const e2e = [];
      const ack = [];
      const rtt = [];
      for (let i = 0; i < N + 20; i++) {
        const clientMsgId = randomUUID();
        const delivered = b.waitFor(
          'DELIVER',
          (f) => f.payload.message.clientMsgId === clientMsgId,
        );
        const t0 = performance.now();
        const acked = a
          .sendMessage(conv.conversationId, `latency probe ${i}`, { clientMsgId })
          .then(() => performance.now() - t0);
        await delivered;
        const t1 = performance.now() - t0;
        const tAck = await acked;
        if (i >= 20) {
          // first 20 = warm-up (JIT, prepared statements)
          e2e.push(t1);
          ack.push(tAck);
        }
      }
      for (let i = 0; i < 200; i++) rtt.push((await a.ping()).rtt);
      await a.close();
      await b.close();
      const r = {
        protocol: k.label,
        key: k.key,
        e2eMs: summarize(e2e),
        ackMs: summarize(ack),
        rttMs: summarize(rtt),
      };
      results.push(r);
      console.log(
        `  ${k.label.padEnd(10)} e2e avg ${r.e2eMs.avg} ms  p50 ${r.e2eMs.p50}  p95 ${r.e2eMs.p95}  p99 ${r.e2eMs.p99} | ack p50 ${r.ackMs.p50} | rtt p50 ${r.rttMs.p50}`,
      );
    }
  } finally {
    await srv.stop();
  }
  writeResult(
    'latency',
    {
      description: 'End-to-end latency on one machine (loopback), sequential sends',
      messagesPerProtocol: N,
      results,
    },
    results.map((r) => ({
      protocol: r.protocol,
      n: r.e2eMs.n,
      avg: r.e2eMs.avg,
      p50: r.e2eMs.p50,
      p95: r.e2eMs.p95,
      p99: r.e2eMs.p99,
      max: r.e2eMs.max,
      ack_p50: r.ackMs.p50,
      rtt_p50: r.rttMs.p50,
    })),
  );
  writeFigure(
    'latency',
    barChart({
      title: `End-to-end latency per protocol (${N} messages, loopback)`,
      yLabel: 'milliseconds',
      categories: ['avg', 'p50', 'p95', 'p99'],
      series: results.map((r) => ({
        name: r.protocol,
        values: [r.e2eMs.avg, r.e2eMs.p50, r.e2eMs.p95, r.e2eMs.p99],
      })),
      unit: ' ms',
    }),
  );
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
