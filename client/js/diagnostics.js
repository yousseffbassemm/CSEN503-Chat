/**
 * diagnostics.js — in-app network test for the "network conditions" performance metric.
 *
 * Layer: Application (measurement). The team stands near the Wi-Fi access point, then far
 * away / in another room, and runs this test on each phone. It sends N PINGs over the
 * *current* protocol (one at a time, 50 ms apart), measures each round-trip with
 * performance.now() (sub-ms precision, immune to clock adjustments), counts timeouts as loss,
 * and uploads the samples with a label to POST /api/diagnostics; the server saves them in
 * docs/results/network/ where `npm run bench` turns them into the near-vs-far table/chart.
 */

import { esc } from './ui.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function summarize(samples, sent) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  const avg = samples.reduce((a, b) => a + b, 0) / (samples.length || 1);
  const jitter =
    samples.length > 1
      ? samples.slice(1).reduce((a, c, i) => a + Math.abs(c - samples[i]), 0) / (samples.length - 1)
      : 0;
  return {
    sent,
    received: samples.length,
    lossPct: sent ? ((sent - samples.length) / sent) * 100 : 0,
    avg,
    p50: pct(50),
    p95: pct(95),
    max: sorted[sorted.length - 1],
    jitter,
  };
}

/**
 * @param {{conn: import('./connection.js').Connection, getUser: () => object, deviceId: string}} deps
 */
export function createDiagnostics({ conn, getUser, deviceId }) {
  const history = [];
  let running = false;
  let progress = null;

  async function run(label, count, onUpdate) {
    running = true;
    const samples = [];
    let sent = 0;
    progress = { done: 0, count, samples };
    onUpdate();
    for (let i = 0; i < count && running; i++) {
      sent++;
      try {
        samples.push(Math.round((await conn.ping(2000)) * 100) / 100);
      } catch {
        // timeout or disconnected → counted as lost
      }
      progress.done = i + 1;
      if (i % 5 === 4 || i === count - 1) onUpdate();
      await sleep(50);
    }
    running = false;
    const summary = { label, protocol: conn.label, at: new Date(), ...summarize(samples, sent) };
    summary.upload = 'uploading…';
    history.unshift(summary);
    onUpdate();
    try {
      const res = await fetch('/api/diagnostics', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label,
          protocol: conn.protocol,
          device: deviceId,
          user: getUser()?.username,
          samples,
          sent,
          userAgent: navigator.userAgent,
        }),
      });
      const body = await res.json();
      summary.upload = res.ok
        ? `saved on server${body.file ? ` (${body.file})` : ''}`
        : `upload failed: ${body.error}`;
    } catch (err) {
      summary.upload = `upload failed: ${err.message}`;
    }
    progress = null;
    onUpdate();
  }

  /** Render the diagnostics sheet into `el`. */
  function render(el) {
    const fmt = (v) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(1));
    el.innerHTML = `
      <p class="muted small">Sends PINGs over the current protocol (<b>${esc(conn.label)}</b>) and measures round-trip time. Run it once <b>near</b> the Wi-Fi access point and once <b>far</b> from it (another room), on each phone.</p>
      <form id="diag-form">
        <label>Location label
          <select id="diag-label">
            <option value="near">near — next to the access point</option>
            <option value="far">far — far from the access point</option>
            <option value="other-room">other-room — behind walls</option>
            <option value="custom">custom…</option>
          </select>
        </label>
        <input id="diag-custom" placeholder="custom label (letters, digits, - _)" hidden maxlength="32" />
        <label>Number of pings <input id="diag-count" type="number" min="10" max="1000" value="100" /></label>
        <button class="btn primary block" ${running ? 'disabled' : ''}>${running ? 'Running…' : 'Run test'}</button>
      </form>
      ${progress ? `<div class="progress"><div style="width:${(progress.done / progress.count) * 100}%"></div></div><p class="small center">${progress.done} / ${progress.count} — last ${fmt(progress.samples[progress.samples.length - 1])} ms</p>` : ''}
      <h3>Results</h3>
      ${
        history.length
          ? `<table class="kv results"><tr><th>label</th><th>proto</th><th>avg</th><th>p50</th><th>p95</th><th>max</th><th>loss</th><th>jitter</th></tr>
        ${history.map((h) => `<tr><td>${esc(h.label)}</td><td>${esc(h.protocol)}</td><td>${fmt(h.avg)}</td><td>${fmt(h.p50)}</td><td>${fmt(h.p95)}</td><td>${fmt(h.max)}</td><td>${h.lossPct.toFixed(1)}%</td><td>${fmt(h.jitter)}</td></tr><tr><td colspan="8" class="muted small">${esc(h.upload)}</td></tr>`).join('')}
        </table><p class="muted small">All times in ms (round trip).</p>`
          : '<p class="muted small">No runs yet.</p>'
      }`;
    const sel = el.querySelector('#diag-label');
    sel.addEventListener(
      'change',
      () => (el.querySelector('#diag-custom').hidden = sel.value !== 'custom'),
    );
    el.querySelector('#diag-form').addEventListener('submit', (e) => {
      e.preventDefault();
      if (running) return;
      let label = sel.value === 'custom' ? el.querySelector('#diag-custom').value : sel.value;
      label = label.replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'custom';
      const count = Math.min(
        1000,
        Math.max(10, Number(el.querySelector('#diag-count').value) || 100),
      );
      run(label, count, () => render(el));
    });
  }

  return {
    render,
    get running() {
      return running;
    },
  };
}
