/**
 * Benchmark 2 — Protocol comparison: JSON-WS vs LMP.
 *  (a) encoded size per frame (all protocol overhead included) at several body sizes,
 *      for SEND (client→server) and DELIVER (server→client); plaintext and encrypted bodies
 *  (b) CPU cost: encode + decode time per frame (µs)
 *  (c) on the wire: throughput and latency with all clients on one protocol (load generator)
 */
import { performance } from 'node:perf_hooks';
import * as J from '../shared/protocol/jsonCodec.js';
import * as B from '../shared/protocol/binaryCodec.js';
import { startServerProcess } from './lib/serverProc.js';
import { runLoad } from '../tools/lib/loadgen.js';
import { round } from './lib/stats.js';
import { writeResult, writeFigure } from './lib/output.js';
import { barChart } from './lib/svg.js';

const SIZES = [16, 64, 256, 1024, 4096];
const now = 1767225600000;
const body = (n) => 'x'.repeat(n);
const b64 = (n) => Buffer.alloc(n, 7).toString('base64');

function frames(size, encrypted) {
  const content = encrypted ? { ciphertext: b64(size + 16), nonce: b64(24) } : { body: body(size) };
  return {
    SEND: {
      type: 'SEND',
      id: 123456,
      ts: now,
      payload: {
        clientMsgId: '0b5c2f8e-6d1a-4c3b-9e7f-2a4d6c8b1e3f',
        conversationId: 12,
        clientTs: now,
        ...content,
      },
    },
    DELIVER: {
      type: 'DELIVER',
      id: 654321,
      ts: now,
      payload: {
        message: {
          serverMsgId: 104857,
          conversationId: 12,
          seq: 4821,
          senderId: 3,
          clientMsgId: '0b5c2f8e-6d1a-4c3b-9e7f-2a4d6c8b1e3f',
          kind: 'text',
          clientTs: now,
          serverTs: now + 2,
          ...content,
        },
      },
    },
  };
}

function timeCodec(codec, frame, iters) {
  for (let i = 0; i < 2000; i++) codec.decode(codec.encode(frame)); // warm-up
  let t = performance.now();
  let enc;
  for (let i = 0; i < iters; i++) enc = codec.encode(frame);
  const encUs = ((performance.now() - t) * 1000) / iters;
  t = performance.now();
  for (let i = 0; i < iters; i++) codec.decode(enc);
  const decUs = ((performance.now() - t) * 1000) / iters;
  return { encodeUs: round(encUs, 2), decodeUs: round(decUs, 2) };
}

export async function run() {
  console.log('[protocols] encoded size and codec CPU cost');
  const sizeRows = [];
  for (const encrypted of [false, true]) {
    for (const size of SIZES) {
      const f = frames(size, encrypted);
      for (const type of ['SEND', 'DELIVER']) {
        const jsonBytes = Buffer.byteLength(J.encode(f[type]));
        const lmpBytes = B.encode(f[type]).length;
        const iters = size >= 1024 ? 20000 : 50000;
        const tj = timeCodec(J, f[type], iters);
        const tb = timeCodec(B, f[type], iters);
        sizeRows.push({
          type,
          encrypted,
          bodyBytes: size,
          jsonBytes,
          lmpBytes,
          jsonOverhead: jsonBytes - size,
          lmpOverhead: lmpBytes - size,
          lmpVsJsonPct: round((1 - lmpBytes / jsonBytes) * 100, 1),
          jsonEncodeUs: tj.encodeUs,
          jsonDecodeUs: tj.decodeUs,
          lmpEncodeUs: tb.encodeUs,
          lmpDecodeUs: tb.decodeUs,
        });
      }
    }
  }
  for (const r of sizeRows.filter((x) => x.type === 'DELIVER' && !x.encrypted)) {
    console.log(
      `  DELIVER body ${String(r.bodyBytes).padStart(4)} B: JSON ${r.jsonBytes} B, LMP ${r.lmpBytes} B (−${r.lmpVsJsonPct}%) | enc+dec JSON ${round(r.jsonEncodeUs + r.jsonDecodeUs)} µs, LMP ${round(r.lmpEncodeUs + r.lmpDecodeUs)} µs`,
    );
  }

  console.log(
    '[protocols] wire throughput/latency: 10 clients × 20 msg/s × 10 s, group of 10, one protocol at a time',
  );
  const wire = [];
  for (const mix of [['json'], ['lmp'], ['lmp-tcp']]) {
    const srv = await startServerProcess();
    try {
      const m0 = await srv.metrics();
      const r = await runLoad({
        httpPort: srv.ports.http,
        tcpPort: srv.ports.tcp,
        clients: 10,
        rate: 20,
        durationMs: 10000,
        protocolMix: mix,
        topology: 'group',
        prefix: `p${mix[0].replace('-', '')}_`,
      });
      const m1 = await srv.metrics();
      const label = { json: 'JSON-WS', lmp: 'LMP / WS', 'lmp-tcp': 'LMP / TCP' }[mix[0]];
      const row = {
        protocol: label,
        ok: r.ok,
        messages: r.acked,
        throughputMsgsPerSec: r.throughputMsgsPerSec,
        e2eP50Ms: r.e2eLatencyMs.p50,
        e2eP95Ms: r.e2eLatencyMs.p95,
        e2eP99Ms: r.e2eLatencyMs.p99,
        serverBytesIn: m1.counters.bytesIn - m0.counters.bytesIn,
        serverBytesOut: m1.counters.bytesOut - m0.counters.bytesOut,
        serverCpuMs:
          m1.process.cpuUserMs +
          m1.process.cpuSystemMs -
          m0.process.cpuUserMs -
          m0.process.cpuSystemMs,
      };
      row.bytesPerMessageOut = round(row.serverBytesOut / (r.acked * 9), 1); // each message fans out to 9 recipients
      wire.push(row);
      console.log(
        `  ${label.padEnd(10)} ok=${r.ok} ${r.throughputMsgsPerSec} msg/s  e2e p50 ${row.e2eP50Ms} ms p95 ${row.e2eP95Ms}  server out ${row.serverBytesOut} B (${row.bytesPerMessageOut} B/delivery)  cpu ${row.serverCpuMs} ms`,
      );
    } finally {
      await srv.stop();
    }
  }

  writeResult(
    'protocols',
    {
      description: 'JSON-WS vs LMP: encoded size, codec CPU cost, wire behaviour',
      sizes: sizeRows,
      wire,
    },
    sizeRows,
  );
  const plainDeliver = sizeRows.filter((r) => r.type === 'DELIVER' && !r.encrypted);
  writeFigure(
    'protocol-size',
    barChart({
      title: 'Encoded DELIVER frame size by body size',
      yLabel: 'bytes on the wire (incl. all protocol overhead)',
      categories: plainDeliver.map((r) => `${r.bodyBytes} B`),
      xLabel: 'message body size',
      series: [
        { name: 'JSON-WS', values: plainDeliver.map((r) => r.jsonBytes) },
        { name: 'LMP', values: plainDeliver.map((r) => r.lmpBytes) },
      ],
    }),
  );
  writeFigure(
    'protocol-overhead',
    barChart({
      title: 'Protocol overhead per DELIVER frame (frame size − body size)',
      yLabel: 'bytes',
      categories: plainDeliver.map((r) => `${r.bodyBytes} B`),
      xLabel: 'message body size',
      series: [
        { name: 'JSON-WS', values: plainDeliver.map((r) => r.jsonOverhead) },
        { name: 'LMP', values: plainDeliver.map((r) => r.lmpOverhead) },
      ],
    }),
  );
  writeFigure(
    'protocol-cpu',
    barChart({
      title: 'Codec CPU cost per DELIVER frame (encode + decode)',
      yLabel: 'microseconds',
      categories: plainDeliver.map((r) => `${r.bodyBytes} B`),
      xLabel: 'message body size',
      series: [
        {
          name: 'JSON-WS',
          values: plainDeliver.map((r) => round(r.jsonEncodeUs + r.jsonDecodeUs)),
        },
        { name: 'LMP', values: plainDeliver.map((r) => round(r.lmpEncodeUs + r.lmpDecodeUs)) },
      ],
    }),
  );
  return { sizeRows, wire };
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
