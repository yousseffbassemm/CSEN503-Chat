/**
 * Benchmark 3 — Scalability: latency, throughput and server CPU/memory as the number of
 * simultaneously connected clients grows (2, 5, 10, 25, 50, 100; 2 is the smallest
 * setup with a recipient).
 *
 * Each simulated phone sends 2 messages/s to its neighbour (direct chats, ring topology) for
 * 10 s over a mix of JSON-WS, LMP/WS and LMP/TCP. The server runs in its own process; its CPU
 * time and RSS come from /api/metrics. Every run also checks exactly-once delivery.
 */
import { startServerProcess } from './lib/serverProc.js';
import { runLoad } from '../tools/lib/loadgen.js';
import { round } from './lib/stats.js';
import { writeResult, writeFigure } from './lib/output.js';
import { lineChart } from './lib/svg.js';

const STEPS = (process.env.BENCH_CLIENTS ?? '2,5,10,25,50,100').split(',').map(Number);
const RATE = 2;
const DURATION_MS = Number(process.env.BENCH_DURATION_MS ?? 10000);

export async function run() {
  console.log(
    `[scalability] ${STEPS.join(', ')} clients × ${RATE} msg/s × ${DURATION_MS / 1000} s`,
  );
  const rows = [];
  for (const n of STEPS) {
    const srv = await startServerProcess();
    try {
      const m0 = await srv.metrics();
      const t0 = Date.now();
      let peakRss = m0.process.rssMB;
      const sampler = setInterval(
        () =>
          srv
            .metrics()
            .then((m) => (peakRss = Math.max(peakRss, m.process.rssMB)))
            .catch(() => {}),
        500,
      );
      const r = await runLoad({
        httpPort: srv.ports.http,
        tcpPort: srv.ports.tcp,
        clients: n,
        rate: RATE,
        durationMs: DURATION_MS,
        protocolMix: ['json', 'lmp', 'lmp-tcp'],
        topology: 'pairs',
        prefix: `s${n}_`,
      });
      clearInterval(sampler);
      const m1 = await srv.metrics();
      const elapsedMs = Date.now() - t0;
      const cpuMs =
        m1.process.cpuUserMs +
        m1.process.cpuSystemMs -
        (m0.process.cpuUserMs + m0.process.cpuSystemMs);
      const row = {
        clients: n,
        ok: r.ok,
        messages: r.acked,
        missing: r.missing,
        extra: r.extra,
        throughputMsgsPerSec: r.throughputMsgsPerSec,
        e2eAvgMs: r.e2eLatencyMs.avg,
        e2eP50Ms: r.e2eLatencyMs.p50,
        e2eP95Ms: r.e2eLatencyMs.p95,
        e2eP99Ms: r.e2eLatencyMs.p99,
        ackP50Ms: r.ackLatencyMs.p50,
        serverCpuPct: round((cpuMs / elapsedMs) * 100, 1),
        serverRssMB: round(peakRss, 1),
        serverProcessingP50Ms: m1.latency.processingMs.p50,
        serverProcessingP99Ms: m1.latency.processingMs.p99,
      };
      rows.push(row);
      console.log(
        `  ${String(n).padStart(3)} clients: ok=${row.ok} ${row.throughputMsgsPerSec} msg/s  e2e p50 ${row.e2eP50Ms} p95 ${row.e2eP95Ms} p99 ${row.e2eP99Ms} ms  cpu ${row.serverCpuPct}%  rss ${row.serverRssMB} MB`,
      );
    } finally {
      await srv.stop();
    }
  }
  writeResult(
    'scalability',
    {
      description: `Ring of direct chats, ${RATE} msg/s per client, ${DURATION_MS / 1000} s, mixed protocols, loopback`,
      rows,
    },
    rows,
  );
  const x = rows.map((r) => r.clients);
  writeFigure(
    'scalability-latency',
    lineChart({
      title: 'End-to-end latency vs number of connected clients',
      yLabel: 'milliseconds',
      x,
      xLabel: 'connected clients (each sends 2 msg/s)',
      series: [
        { name: 'p50', values: rows.map((r) => r.e2eP50Ms) },
        { name: 'p95', values: rows.map((r) => r.e2eP95Ms) },
        { name: 'p99', values: rows.map((r) => r.e2eP99Ms) },
      ],
    }),
  );
  writeFigure(
    'scalability-throughput',
    lineChart({
      title: 'Server throughput vs number of connected clients',
      yLabel: 'messages stored per second',
      x,
      xLabel: 'connected clients',
      series: [{ name: 'throughput', values: rows.map((r) => r.throughputMsgsPerSec) }],
    }),
  );
  writeFigure(
    'scalability-cpu',
    lineChart({
      title: 'Server CPU usage vs number of connected clients',
      yLabel: '% of one core',
      x,
      xLabel: 'connected clients',
      series: [{ name: 'CPU %', values: rows.map((r) => r.serverCpuPct) }],
    }),
  );
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
