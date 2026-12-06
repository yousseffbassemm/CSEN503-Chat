/**
 * Benchmark 6 (advanced option) — UDP vs TCP: round-trip time, throughput and loss.
 *
 * Echo servers run in a separate process (bench/lib/echoServers.js). For each message size:
 *  - paced:  1000 messages, one every 2 ms → RTT distribution (latency without overload)
 *  - burst:  5000 messages as fast as possible → completion time (goodput) and loss
 * UDP gives no delivery guarantee: anything not echoed within 1 s counts as lost. TCP never
 * loses (it retransmits) but under a burst it queues → head-of-line blocking raises RTT.
 * Loopback hides real Wi-Fi loss; run it across the LAN with
 *   node bench/lib/echoServers.js 0.0.0.0   (on laptop A)
 *   ECHO_HOST=<A's IP> ECHO_TCP_PORT=… ECHO_UDP_PORT=… node bench/udp-vs-tcp.js   (on laptop B)
 */
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { ROOT, writeResult, writeFigure } from './lib/output.js';
import { summarize, round } from './lib/stats.js';
import { barChart } from './lib/svg.js';

const SIZES = [64, 512, 1400, 8192];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePayload(size, i) {
  const b = Buffer.alloc(size, 0x61);
  b.writeUInt32BE(i, 0);
  return b;
}

async function udpRun(host, port, size, count, gapMs) {
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => {});
  const sentAt = new Float64Array(count);
  const rtts = [];
  let received = 0;
  let lastAt = 0;
  sock.on('message', (m) => {
    const i = m.readUInt32BE(0);
    if (i < count && sentAt[i] > 0) {
      rtts.push(performance.now() - sentAt[i]);
      sentAt[i] = -1; // dedup
      received++;
      lastAt = performance.now();
    }
  });
  await new Promise((r) => sock.bind(0, r));
  const t0 = performance.now();
  let sendErrors = 0;
  for (let i = 0; i < count; i++) {
    sentAt[i] = performance.now();
    sock.send(makePayload(size, i), port, host, (err) => err && sendErrors++);
    if (gapMs) await sleep(gapMs);
    else if (i % 200 === 199) await new Promise((r) => setImmediate(r));
  }
  const deadline = performance.now() + 1000;
  while (received < count && performance.now() < deadline) await sleep(5);
  sock.close();
  const elapsed = ((received === count ? lastAt : performance.now() - 1000) - t0) / 1000;
  return {
    sent: count,
    received,
    lossPct: round(((count - received) / count) * 100, 2),
    sendErrors,
    rttMs: summarize(rtts),
    elapsedSec: round(elapsed, 3),
    goodputMsgsPerSec: round(received / elapsed, 0),
  };
}

async function tcpRun(host, port, size, count, gapMs) {
  const sock = net.connect(port, host);
  sock.setNoDelay(true);
  await new Promise((r, j) => sock.once('connect', r).once('error', j));
  const sentAt = new Float64Array(count);
  const rtts = [];
  let received = 0;
  let buf = Buffer.alloc(0);
  let lastAt = 0;
  const done = new Promise((resolve) => {
    sock.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        const i = buf.readUInt32BE(4);
        rtts.push(performance.now() - sentAt[i]);
        received++;
        buf = buf.subarray(4 + len);
        if (received === count) {
          lastAt = performance.now();
          resolve();
        }
      }
    });
  });
  const t0 = performance.now();
  for (let i = 0; i < count; i++) {
    const p = makePayload(size, i);
    const frame = Buffer.alloc(4 + size);
    frame.writeUInt32BE(size, 0);
    p.copy(frame, 4);
    sentAt[i] = performance.now();
    if (!sock.write(frame) && !gapMs) await new Promise((r) => sock.once('drain', r));
    if (gapMs) await sleep(gapMs);
  }
  await Promise.race([done, sleep(10000)]);
  sock.destroy();
  const elapsed = ((lastAt || performance.now()) - t0) / 1000;
  return {
    sent: count,
    received,
    lossPct: round(((count - received) / count) * 100, 2),
    rttMs: summarize(rtts),
    elapsedSec: round(elapsed, 3),
    goodputMsgsPerSec: round(received / elapsed, 0),
  };
}

export async function run() {
  let host = process.env.ECHO_HOST;
  let ports;
  let child = null;
  if (!host) {
    host = '127.0.0.1';
    child = spawn(process.execPath, [path.join(ROOT, 'bench', 'lib', 'echoServers.js'), host], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    ports = JSON.parse(
      await new Promise((r) => readline.createInterface({ input: child.stdout }).once('line', r)),
    );
  } else {
    ports = { tcp: Number(process.env.ECHO_TCP_PORT), udp: Number(process.env.ECHO_UDP_PORT) };
  }
  console.log(`[udp-vs-tcp] echo servers at ${host} tcp:${ports.tcp} udp:${ports.udp}`);
  const rows = [];
  try {
    for (const size of SIZES) {
      for (const mode of ['paced', 'burst']) {
        const count = mode === 'paced' ? 1000 : 5000;
        const gap = mode === 'paced' ? 2 : 0;
        const u = await udpRun(host, ports.udp, size, count, gap);
        const t = await tcpRun(host, ports.tcp, size, count, gap);
        for (const [proto, r] of [
          ['UDP', u],
          ['TCP', t],
        ]) {
          rows.push({
            transport: proto,
            mode,
            sizeBytes: size,
            sent: r.sent,
            received: r.received,
            lossPct: r.lossPct,
            rttAvgMs: r.rttMs.avg,
            rttP50Ms: r.rttMs.p50,
            rttP95Ms: r.rttMs.p95,
            rttP99Ms: r.rttMs.p99,
            goodputMsgsPerSec: r.goodputMsgsPerSec,
            elapsedSec: r.elapsedSec,
          });
        }
        console.log(
          `  ${String(size).padStart(5)} B ${mode.padEnd(5)}: UDP p50 ${u.rttMs.p50} ms p99 ${u.rttMs.p99} loss ${u.lossPct}% ${u.goodputMsgsPerSec}/s | TCP p50 ${t.rttMs.p50} ms p99 ${t.rttMs.p99} loss ${t.lossPct}% ${t.goodputMsgsPerSec}/s`,
        );
      }
    }
  } finally {
    child?.kill();
  }
  writeResult(
    'udp-vs-tcp',
    {
      description: 'Echo round trips; paced = 1000 msgs every 2 ms, burst = 5000 msgs back-to-back',
      host,
      rows,
    },
    rows,
  );
  const pick = (mode, proto, k) =>
    SIZES.map(
      (s) => rows.find((r) => r.mode === mode && r.transport === proto && r.sizeBytes === s)[k],
    );
  writeFigure(
    'udp-tcp-rtt',
    barChart({
      title: 'Echo RTT p50, paced (1 msg / 2 ms)',
      yLabel: 'milliseconds',
      categories: SIZES.map((s) => `${s} B`),
      xLabel: 'message size',
      series: [
        { name: 'UDP', values: pick('paced', 'UDP', 'rttP50Ms') },
        { name: 'TCP', values: pick('paced', 'TCP', 'rttP50Ms') },
      ],
    }),
  );
  writeFigure(
    'udp-tcp-burst',
    barChart({
      title: 'Burst of 5000 messages: delivered share',
      yLabel: '% of messages echoed back',
      categories: SIZES.map((s) => `${s} B`),
      xLabel: 'message size',
      series: [
        { name: 'UDP', values: pick('burst', 'UDP', 'lossPct').map((l) => round(100 - l, 1)) },
        { name: 'TCP', values: pick('burst', 'TCP', 'lossPct').map((l) => round(100 - l, 1)) },
      ],
    }),
  );
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
