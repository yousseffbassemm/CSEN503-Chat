/**
 * dashboard.js — HTTP API for monitoring: /api/metrics (JSON), /api/metrics/stream (SSE),
 * raw DB rows, and upload of phone diagnostics (near/far Wi-Fi latency tests).
 *
 * Layer: Application (monitoring). Grading item: real-time server metrics. The live dashboard
 * page (/dashboard) subscribes to the Server-Sent Events stream, so it updates every second
 * without polling or refreshing. (SSE is a third, standard application-layer protocol used
 * here for monitoring only — allowed by the spec: "You may use other application layer
 * protocols beyond these two for other purposes".)
 */

import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

/**
 * @param {object} svc {config, metrics, sessions, store, info, log}
 * @returns {import('express').Router}
 */
export function createDashboardRouter(svc) {
  const { config, metrics, sessions, store } = svc;
  const r = express.Router();
  /** In-memory list of diagnostics summaries uploaded since start (also written to disk). */
  const diagnostics = [];

  const snapshot = () =>
    metrics.snapshot(sessions, { db: { driver: svc.dbDriver, ...store.counts() } });

  r.get('/health', (_req, res) => res.json({ ok: true, uptimeSec: Math.round(process.uptime()) }));

  r.get('/info', (_req, res) => res.json(svc.info()));

  r.get('/metrics', (_req, res) => res.json(snapshot()));

  // Server-Sent Events: one long-lived HTTP response, a `data:` line per second.
  r.get('/metrics/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('retry: 2000\n\n');
    const push = () => res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    push();
    const t = setInterval(push, 1000);
    req.on('close', () => clearInterval(t));
  });

  /** Raw rows exactly as stored: proves the server only holds ciphertext for E2E chats. */
  r.get('/debug/messages', (req, res) => {
    const limit = Math.min(Number.parseInt(req.query.limit, 10) || 20, 200);
    res.json(store.rawRecentMessages(limit));
  });

  r.get('/diagnostics', (_req, res) => res.json(diagnostics));

  /**
   * Upload of an in-app 100-ping test from a phone (client/js/diagnostics.js).
   * Body: {label, protocol, transport?, device?, samples: number[], sent, lost, userAgent?}
   */
  r.post('/diagnostics', express.json({ limit: '256kb' }), (req, res) => {
    const b = req.body ?? {};
    const label = String(b.label ?? '')
      .replace(/[^a-z0-9_-]/gi, '')
      .slice(0, 32);
    const samples = Array.isArray(b.samples)
      ? b.samples.filter((x) => Number.isFinite(x) && x >= 0 && x < 60000)
      : [];
    if (!label || samples.length === 0 || samples.length > 5000) {
      res.status(400).json({ error: 'label and 1..5000 numeric samples are required' });
      return;
    }
    const sorted = [...samples].sort((a, b2) => a - b2);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    const avg = samples.reduce((a, c) => a + c, 0) / samples.length;
    const jitter =
      samples.length > 1
        ? samples.slice(1).reduce((a, c, i) => a + Math.abs(c - samples[i]), 0) /
          (samples.length - 1)
        : 0;
    const sent = Number.isInteger(b.sent) ? b.sent : samples.length;
    const summary = {
      label,
      protocol: String(b.protocol ?? 'unknown').slice(0, 16),
      device: String(b.device ?? '').slice(0, 64),
      user: String(b.user ?? '').slice(0, 32),
      userAgent: String(b.userAgent ?? req.headers['user-agent'] ?? '').slice(0, 200),
      ip: (req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
      at: new Date().toISOString(),
      sent,
      received: samples.length,
      lossPct: sent > 0 ? Math.round(((sent - samples.length) / sent) * 10000) / 100 : 0,
      rttMs: {
        avg: round(avg),
        min: round(sorted[0]),
        p50: round(pct(50)),
        p95: round(pct(95)),
        p99: round(pct(99)),
        max: round(sorted[sorted.length - 1]),
      },
      jitterMs: round(jitter),
    };
    diagnostics.push(summary);
    try {
      const dir = path.join(config.resultsDir, 'network');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${label}-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify({ ...summary, samples }, null, 2));
      summary.file = path.relative(process.cwd(), file);
    } catch (err) {
      svc.log.error('[diagnostics] could not save result:', err.message);
    }
    svc.log.info(
      `[diagnostics] "${label}" from ${summary.ip}: avg ${summary.rttMs.avg} ms, p95 ${summary.rttMs.p95} ms, loss ${summary.lossPct}%`,
    );
    res.json(summary);
  });

  return r;
}

const round = (v) => Math.round(v * 100) / 100;
