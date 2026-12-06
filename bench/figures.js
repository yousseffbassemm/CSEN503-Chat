#!/usr/bin/env node
/**
 * figures.js — re-draw every SVG figure from the saved JSON results (no re-measuring).
 * Usage: npm run figures
 */
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS, writeFigure } from './lib/output.js';
import { barChart, lineChart } from './lib/svg.js';
import { round } from './lib/stats.js';

const load = (n) => {
  const f = path.join(RESULTS, `${n}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
};

const lat = load('latency');
if (lat) {
  writeFigure(
    'latency',
    barChart({
      title: `End-to-end latency per protocol (${lat.messagesPerProtocol} messages, loopback)`,
      yLabel: 'milliseconds',
      categories: ['avg', 'p50', 'p95', 'p99'],
      series: lat.results.map((r) => ({
        name: r.protocol,
        values: [r.e2eMs.avg, r.e2eMs.p50, r.e2eMs.p95, r.e2eMs.p99],
      })),
    }),
  );
}
const pr = load('protocols');
if (pr) {
  const d = pr.sizes.filter((r) => r.type === 'DELIVER' && !r.encrypted);
  const cats = d.map((r) => `${r.bodyBytes} B`);
  writeFigure(
    'protocol-size',
    barChart({
      title: 'Encoded DELIVER frame size by body size',
      yLabel: 'bytes on the wire (incl. all protocol overhead)',
      categories: cats,
      xLabel: 'message body size',
      series: [
        { name: 'JSON-WS', values: d.map((r) => r.jsonBytes) },
        { name: 'LMP', values: d.map((r) => r.lmpBytes) },
      ],
    }),
  );
  writeFigure(
    'protocol-overhead',
    barChart({
      title: 'Protocol overhead per DELIVER frame (frame size − body size)',
      yLabel: 'bytes',
      categories: cats,
      xLabel: 'message body size',
      series: [
        { name: 'JSON-WS', values: d.map((r) => r.jsonOverhead) },
        { name: 'LMP', values: d.map((r) => r.lmpOverhead) },
      ],
    }),
  );
  writeFigure(
    'protocol-cpu',
    barChart({
      title: 'Codec CPU cost per DELIVER frame (encode + decode)',
      yLabel: 'microseconds',
      categories: cats,
      xLabel: 'message body size',
      series: [
        { name: 'JSON-WS', values: d.map((r) => round(r.jsonEncodeUs + r.jsonDecodeUs)) },
        { name: 'LMP', values: d.map((r) => round(r.lmpEncodeUs + r.lmpDecodeUs)) },
      ],
    }),
  );
}
const sc = load('scalability');
if (sc) {
  const x = sc.rows.map((r) => r.clients);
  writeFigure(
    'scalability-latency',
    lineChart({
      title: 'End-to-end latency vs number of connected clients',
      yLabel: 'milliseconds',
      x,
      xLabel: 'connected clients (each sends 2 msg/s)',
      series: [
        { name: 'p50', values: sc.rows.map((r) => r.e2eP50Ms) },
        { name: 'p95', values: sc.rows.map((r) => r.e2eP95Ms) },
        { name: 'p99', values: sc.rows.map((r) => r.e2eP99Ms) },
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
      series: [{ name: 'throughput', values: sc.rows.map((r) => r.throughputMsgsPerSec) }],
    }),
  );
  writeFigure(
    'scalability-cpu',
    lineChart({
      title: 'Server CPU usage vs number of connected clients',
      yLabel: '% of one core',
      x,
      xLabel: 'connected clients',
      series: [{ name: 'CPU %', values: sc.rows.map((r) => r.serverCpuPct) }],
    }),
  );
}
const en = load('encryption');
if (en) {
  const c = en.perMessage;
  writeFigure(
    'encryption-size',
    barChart({
      title: 'SEND frame size: plaintext vs encrypted',
      yLabel: 'bytes on the wire',
      categories: c.map((r) => `${r.bodyBytes} B`),
      xLabel: 'message body size',
      series: [
        { name: 'JSON plain', values: c.map((r) => r.jsonPlainBytes) },
        { name: 'JSON encrypted', values: c.map((r) => r.jsonEncryptedBytes) },
        { name: 'LMP plain', values: c.map((r) => r.lmpPlainBytes) },
        { name: 'LMP encrypted', values: c.map((r) => r.lmpEncryptedBytes) },
      ],
    }),
  );
  writeFigure(
    'encryption-latency',
    barChart({
      title: 'End-to-end latency, 64-byte messages, plaintext vs encrypted',
      yLabel: 'milliseconds',
      categories: ['avg', 'p50', 'p95', 'p99'],
      series: en.latency.map((l) => ({
        name: `${l.protocol} ${l.encrypted ? 'encrypted' : 'plain'}`,
        values: [l.avg, l.p50, l.p95, l.p99],
      })),
    }),
  );
}
const ut = load('udp-vs-tcp');
if (ut) {
  const sizes = [...new Set(ut.rows.map((r) => r.sizeBytes))];
  const pick = (mode, t, k) =>
    sizes.map(
      (s) => ut.rows.find((r) => r.mode === mode && r.transport === t && r.sizeBytes === s)[k],
    );
  writeFigure(
    'udp-tcp-rtt',
    barChart({
      title: 'Echo RTT p50, paced (1 msg / 2 ms)',
      yLabel: 'milliseconds',
      categories: sizes.map((s) => `${s} B`),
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
      categories: sizes.map((s) => `${s} B`),
      xLabel: 'message size',
      series: [
        { name: 'UDP', values: pick('burst', 'UDP', 'lossPct').map((l) => round(100 - l, 1)) },
        { name: 'TCP', values: pick('burst', 'TCP', 'lossPct').map((l) => round(100 - l, 1)) },
      ],
    }),
  );
}
