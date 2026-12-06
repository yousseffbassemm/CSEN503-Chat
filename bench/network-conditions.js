/**
 * Benchmark 5 — Network conditions: phone near vs far from the Wi-Fi access point.
 *
 * This one must be measured physically: each phone runs Settings → Network diagnostics
 * (client/js/diagnostics.js) once "near" and once "far"; the server stores every upload in
 * docs/results/network/<label>-<time>.json. This script aggregates those files per label.
 * If there are no uploads yet it writes a clearly marked TODO instead of inventing numbers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RESULTS, writeResult, writeFigure } from './lib/output.js';
import { summarize, round } from './lib/stats.js';
import { barChart } from './lib/svg.js';

export async function run() {
  console.log('[network-conditions] aggregating phone diagnostics uploads');
  const dir = path.join(RESULTS, 'network');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
  if (files.length === 0) {
    const todo = {
      status: 'TODO(measure on phones)',
      instructions: [
        'npm start on the laptop; connect every phone to the same Wi-Fi.',
        'On each phone: Settings (gear) → Network diagnostics → label "near", 100 pings → Run test (stand ~1 m from the access point).',
        'Repeat with label "far" (other end of the corridor / another room, 1-2 walls away).',
        'Optionally repeat both on the other protocol (Settings → protocol toggle).',
        'Run: npm run bench:network   (or npm run bench) to regenerate this file, the CSV and docs/figures/network-conditions.svg.',
      ],
    };
    writeResult('network-conditions', todo);
    console.log('  no uploads yet → wrote TODO(measure on phones)');
    return todo;
  }
  const byLabel = new Map();
  for (const f of files) {
    const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!byLabel.has(d.label))
      byLabel.set(d.label, {
        runs: 0,
        samples: [],
        sent: 0,
        received: 0,
        jitter: [],
        devices: new Set(),
        protocols: new Set(),
      });
    const e = byLabel.get(d.label);
    e.runs++;
    e.samples.push(...d.samples);
    e.sent += d.sent;
    e.received += d.received;
    e.jitter.push(d.jitterMs);
    e.devices.add(d.user || d.device || d.ip);
    e.protocols.add(d.protocol);
  }
  const rows = [...byLabel].map(([label, e]) => {
    const s = summarize(e.samples);
    return {
      label,
      runs: e.runs,
      devices: e.devices.size,
      protocols: [...e.protocols].join('+'),
      pings: e.sent,
      lossPct: round(((e.sent - e.received) / e.sent) * 100, 2),
      rttAvgMs: s.avg,
      rttP50Ms: s.p50,
      rttP95Ms: s.p95,
      rttP99Ms: s.p99,
      rttMaxMs: s.max,
      jitterMs: round(e.jitter.reduce((a, b) => a + b, 0) / e.jitter.length, 2),
    };
  });
  const order = ['near', 'far', 'other-room'];
  rows.sort(
    (a, b) =>
      order.indexOf(a.label) +
      99 * (order.indexOf(a.label) < 0) -
      (order.indexOf(b.label) + 99 * (order.indexOf(b.label) < 0)),
  );
  for (const r of rows)
    console.log(
      `  ${r.label.padEnd(10)} ${r.pings} pings from ${r.devices} device(s): avg ${r.rttAvgMs} ms p50 ${r.rttP50Ms} p95 ${r.rttP95Ms} loss ${r.lossPct}% jitter ${r.jitterMs}`,
    );
  writeResult(
    'network-conditions',
    {
      description:
        'Phone → laptop PING RTT over Wi-Fi by distance from the access point (in-app diagnostics)',
      rows,
    },
    rows,
  );
  writeFigure(
    'network-conditions',
    barChart({
      title: 'Wi-Fi round-trip time by distance from the access point',
      yLabel: 'milliseconds (round trip)',
      categories: ['avg', 'p50', 'p95'],
      series: rows.map((r) => ({ name: r.label, values: [r.rttAvgMs, r.rttP50Ms, r.rttP95Ms] })),
    }),
  );
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
