/**
 * Metrics tests: counters, rolling rates, histograms, and the live HTTP endpoints.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RollingRate, Histogram } from '../server/metrics/metrics.js';
import { startTestServer } from './helpers/testServer.js';

test('RollingRate averages complete seconds over the window', () => {
  const r = new RollingRate();
  const base = 1_000_000_000;
  for (let s = 0; s < 10; s++) r.add(5, base + s * 1000);
  assert.equal(r.rate(10, base + 10_000), 5);
  assert.equal(r.rate(1, base + 10_000), 5);
  assert.equal(r.rate(10, base + 70_000), 0, 'old buckets expire');
});

test('Histogram percentiles', () => {
  const h = new Histogram(1000);
  for (let i = 1; i <= 100; i++) h.observe(i);
  const s = h.summary();
  assert.equal(s.p50, 51);
  assert.equal(s.p99, 100);
  assert.equal(s.count, 100);
});

test('/api/metrics reflects connections, protocols and traffic; SSE stream pushes snapshots', async () => {
  const ts = await startTestServer();
  try {
    const a = await ts.user('m_a');
    const b = await ts.user('m_b', { protocol: 'lmp' });
    const conv = await a.openDirect(b.user.id);
    await a.sendMessage(conv.conversationId, 'count me');
    const m = await fetch(`http://127.0.0.1:${ts.ports.http}/api/metrics`).then((r) => r.json());
    assert.equal(m.connections.active, 2);
    assert.deepEqual(m.connections.byProtocol, { 'json-ws': 1, 'lmp-ws': 1 });
    assert.ok(m.counters.chatMessagesStored >= 1);
    assert.ok(m.counters.bytesIn > 0 && m.counters.bytesOut > 0);
    assert.equal(m.clients.length, 2);
    assert.ok(m.clients.some((c) => c.user === 'm_a' && c.protocol === 'JSON-WS'));

    const first = await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${ts.ports.http}/api/metrics/stream`, (res) => {
          assert.equal(res.headers['content-type'], 'text/event-stream');
          let buf = '';
          res.on('data', (d) => {
            buf += d;
            const i = buf.indexOf('data: ');
            const j = buf.indexOf('\n\n', i);
            if (i >= 0 && j > i) {
              res.destroy();
              resolve(JSON.parse(buf.slice(i + 6, j)));
            }
          });
        })
        .on('error', reject);
    });
    assert.equal(first.connections.active, 2);
  } finally {
    await ts.stop();
  }
});

test('diagnostics upload computes stats and saves a result file', async () => {
  const ts = await startTestServer();
  try {
    const res = await fetch(`http://127.0.0.1:${ts.ports.http}/api/diagnostics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'near', protocol: 'lmp', samples: [10, 20, 30, 40], sent: 5 }),
    }).then((r) => r.json());
    assert.equal(res.received, 4);
    assert.equal(res.lossPct, 20);
    assert.equal(res.rttMs.avg, 25);
    const bad = await fetch(`http://127.0.0.1:${ts.ports.http}/api/diagnostics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(bad.status, 400);
  } finally {
    await ts.stop();
  }
});
