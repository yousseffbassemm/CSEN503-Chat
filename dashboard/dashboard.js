/**
 * dashboard.js — live server metrics page (/dashboard).
 *
 * Layer: Application (monitoring). Subscribes to GET /api/metrics/stream (Server-Sent Events):
 * the server pushes a full metrics snapshot every second; EventSource reconnects by itself if
 * the server restarts. Charts are hand-drawn on <canvas> (no CDN, works offline).
 * All user-controlled strings (usernames, device names, message bodies) are inserted with
 * textContent, never innerHTML.
 */

const $ = (s) => document.querySelector(s);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const fmtNum = (v, d = 1) =>
  v == null ? '–' : Number(v).toLocaleString(undefined, { maximumFractionDigits: d });
function fmtBytes(n) {
  if (n == null) return '–';
  if (n < 1024) return `${n.toFixed(0)} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}
function fmtDur(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

/** Build a <tr> from cell values using textContent only. */
function row(cells, tag = 'td') {
  const tr = document.createElement('tr');
  for (const c of cells) {
    const td = document.createElement(tag);
    if (c instanceof Node) td.append(c);
    else td.textContent = c ?? '–';
    tr.append(td);
  }
  return tr;
}
function fillTable(el, header, rows) {
  el.replaceChildren(row(header, 'th'), ...rows.map((r) => row(r)));
}

// ------------------------------------------------------------------ line chart (canvas)

const tooltip = $('#tooltip');

/**
 * Two-series line chart of the last 60 seconds with a crosshair tooltip.
 * @param {HTMLElement} host
 * @param {{name: string, color: string}[]} series  colors are CSS variable names
 * @param {(v:number)=>string} fmt value formatter
 */
function lineChart(host, legendEl, series, fmt) {
  const canvas = document.createElement('canvas');
  host.append(canvas);
  legendEl.replaceChildren(
    ...series.map((s) => {
      const span = document.createElement('span');
      const key = document.createElement('span');
      key.className = 'key';
      key.style.borderColor = `var(${s.color})`;
      span.append(key, document.createTextNode(s.name));
      return span;
    }),
  );
  let data = series.map(() => []);
  let hover = null;
  const pad = { l: 56, r: 64, t: 8, b: 22 };

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = host.clientWidth;
    const h = host.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const n = data[0].length || 60;
    const max = Math.max(1, ...data.flat()) * 1.15;
    const x = (i) => pad.l + (i / Math.max(1, n - 1)) * (w - pad.l - pad.r);
    const y = (v) => pad.t + (1 - v / max) * (h - pad.t - pad.b);

    // recessive grid + axis labels
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = css('--muted');
    ctx.strokeStyle = css('--grid');
    ctx.lineWidth = 1;
    for (let k = 0; k <= 3; k++) {
      const v = (max / 3) * k;
      const yy = Math.round(y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, yy);
      ctx.lineTo(w - pad.r, yy);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(fmt(v), pad.l - 6, yy + 4);
    }
    ctx.textAlign = 'center';
    ctx.fillText('−60 s', x(0), h - 6);
    ctx.fillText('−30 s', x((n - 1) / 2), h - 6);
    ctx.fillText('now', x(n - 1), h - 6);

    // series lines (2px) + direct end labels in text ink
    series.forEach((s, si) => {
      const d = data[si];
      if (!d.length) return;
      ctx.strokeStyle = css(s.color);
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      d.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
      ctx.stroke();
    });
    const ends = series
      .map((s, si) => ({ s, v: data[si][data[si].length - 1] ?? 0 }))
      .sort((a, b) => b.v - a.v);
    let lastY = -Infinity;
    for (const e of ends) {
      let yy = y(e.v) + 4;
      if (yy - lastY < 13) yy = lastY + 13; // avoid label collisions
      lastY = yy;
      ctx.textAlign = 'left';
      ctx.fillStyle = css('--ink-2');
      ctx.fillText(`${e.s.name.split(' ')[0]} ${fmt(e.v)}`, w - pad.r + 6, yy);
    }

    // crosshair
    if (hover !== null && data[0].length) {
      const xx = Math.round(x(hover)) + 0.5;
      ctx.strokeStyle = css('--ink-2');
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xx, pad.t);
      ctx.lineTo(xx, h - pad.b);
      ctx.stroke();
      series.forEach((s, si) => {
        ctx.fillStyle = css(s.color);
        ctx.strokeStyle = css('--surface');
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x(hover), y(data[si][hover]), 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });
    }
  }

  function showTip(ev) {
    const rect = canvas.getBoundingClientRect();
    const n = data[0].length;
    if (!n) return;
    const rel = (ev.clientX - rect.left - pad.l) / (rect.width - pad.l - pad.r);
    hover = Math.max(0, Math.min(n - 1, Math.round(rel * (n - 1))));
    const t = document.createElement('div');
    t.className = 't';
    t.textContent = `${n - 1 - hover} s ago`;
    tooltip.replaceChildren(
      t,
      ...series.map((s, si) => {
        const r = document.createElement('div');
        r.className = 'row';
        const key = document.createElement('span');
        key.className = 'key';
        key.style.borderColor = css(s.color);
        const b = document.createElement('b');
        b.textContent = fmt(data[si][hover]);
        r.append(key, b, document.createTextNode(s.name));
        return r;
      }),
    );
    tooltip.hidden = false;
    tooltip.style.left = `${Math.min(ev.clientX + 14, window.innerWidth - 180)}px`;
    tooltip.style.top = `${ev.clientY + 14}px`;
    draw();
  }
  canvas.addEventListener('pointermove', showTip);
  canvas.addEventListener('pointerleave', () => {
    hover = null;
    tooltip.hidden = true;
    draw();
  });
  new ResizeObserver(draw).observe(host);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);

  return {
    update(next) {
      data = next;
      draw();
    },
  };
}

const framesChart = lineChart(
  $('#chart-frames'),
  $('#legend-frames'),
  [
    { name: 'in (received)', color: '--s1' },
    { name: 'out (sent)', color: '--s2' },
  ],
  (v) => fmtNum(v, 0),
);
const bytesChart = lineChart(
  $('#chart-bytes'),
  $('#legend-bytes'),
  [
    { name: 'in (received)', color: '--s1' },
    { name: 'out (sent)', color: '--s2' },
  ],
  (v) => fmtBytes(v),
);

// ------------------------------------------------------------------ panels

function tile(label, value, detail) {
  const el = document.createElement('div');
  el.className = 'tile';
  const l = document.createElement('div');
  l.className = 'label';
  l.textContent = label;
  const v = document.createElement('div');
  v.className = 'value';
  v.textContent = value;
  const d = document.createElement('div');
  d.className = 'detail';
  d.textContent = detail ?? '';
  el.append(l, v, d);
  return el;
}

const PROTOCOLS = [
  { key: 'json-ws', name: 'JSON-WS', color: '--s1' },
  { key: 'lmp-ws', name: 'LMP / WS', color: '--s2' },
  { key: 'lmp-tcp', name: 'LMP / TCP', color: '--s3' },
];

function render(m) {
  const c = m.connections;
  const r = m.rates;
  $('#tiles').replaceChildren(
    tile(
      'Active connections',
      fmtNum(c.active, 0),
      `peak ${c.peak} · ${c.usersOnline} users online`,
    ),
    tile(
      'Chat messages / s',
      fmtNum(r.chatMessages['10s'], 1),
      `1 s: ${fmtNum(r.chatMessages['1s'], 0)} · 60 s: ${fmtNum(r.chatMessages['60s'], 2)}`,
    ),
    tile(
      'Frames in / out per s',
      `${fmtNum(r.framesIn['10s'], 0)} / ${fmtNum(r.framesOut['10s'], 0)}`,
      '10 s average',
    ),
    tile('Bytes in / s', fmtBytes(r.bytesIn['10s']), `total ${fmtBytes(m.counters.bytesIn)}`),
    tile('Bytes out / s', fmtBytes(r.bytesOut['10s']), `total ${fmtBytes(m.counters.bytesOut)}`),
    tile(
      'Messages stored',
      fmtNum(m.db?.messages ?? m.counters.chatMessagesStored, 0),
      `${m.db?.encryptedMessages ?? 0} encrypted · ${m.db?.users ?? 0} users`,
    ),
    tile(
      'Processing p50 / p99',
      `${fmtNum(m.latency.processingMs.p50, 2)} / ${fmtNum(m.latency.processingMs.p99, 2)} ms`,
      'SEND → stored → ACK',
    ),
    tile(
      'Uptime',
      fmtDur(m.uptimeSec),
      `${fmtNum(m.process.rssMB, 0)} MB RSS · ${m.process.node} · ${m.db?.driver ?? ''}`,
    ),
  );

  framesChart.update([m.series.framesIn, m.series.framesOut]);
  bytesChart.update([m.series.bytesIn, m.series.bytesOut]);

  const max = Math.max(1, ...PROTOCOLS.map((p) => c.byProtocol[p.key] ?? 0));
  $('#protocols').replaceChildren(
    ...PROTOCOLS.map((p) => {
      const n = c.byProtocol[p.key] ?? 0;
      const rowEl = document.createElement('div');
      rowEl.className = 'bar-row';
      rowEl.title = `${p.name}: ${n} connection(s)`;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = p.name;
      const track = document.createElement('div');
      track.className = 'track';
      const fill = document.createElement('div');
      fill.className = 'fill';
      fill.style.width = `${(n / max) * 100}%`;
      fill.style.background = `var(${p.color})`;
      track.append(fill);
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = n;
      rowEl.append(name, track, count);
      return rowEl;
    }),
  );

  const L = m.latency;
  fillTable(
    $('#latency'),
    ['', 'n', 'avg', 'p50', 'p95', 'p99', 'max'],
    [
      [
        'Processing',
        L.processingMs.count,
        L.processingMs.avg,
        L.processingMs.p50,
        L.processingMs.p95,
        L.processingMs.p99,
        L.processingMs.max,
      ].map((v, i) => (i < 2 ? v : fmtNum(v, 2))),
      [
        'End-to-end',
        L.e2eMs.count,
        L.e2eMs.avg,
        L.e2eMs.p50,
        L.e2eMs.p95,
        L.e2eMs.p99,
        L.e2eMs.max,
      ].map((v, i) => (i < 2 ? v : fmtNum(v, 1))),
      [
        'Heartbeat RTT',
        L.rttMs.count,
        L.rttMs.avg,
        L.rttMs.p50,
        L.rttMs.p95,
        L.rttMs.p99,
        L.rttMs.max,
      ].map((v, i) => (i < 2 ? v : fmtNum(v, 1))),
    ],
  );

  const k = m.counters;
  fillTable(
    $('#counters'),
    ['Counter', 'Total'],
    [
      ['Duplicate SENDs rejected', k.duplicatesRejected],
      ['Retransmissions received', k.retransmitsReceived],
      ['Sync requests', k.syncRequests],
      ['Messages replayed by sync', k.syncMessagesReplayed],
      ['Reconnects', k.reconnects],
      ['Deliveries (fan-out)', k.deliveries],
      [
        'Protocol errors',
        `${k.protocolErrors}${
          Object.keys(m.errorsByCode).length
            ? ` (${Object.entries(m.errorsByCode)
                .map(([n, v]) => `${n} ${v}`)
                .join(', ')})`
            : ''
        }`,
      ],
      ['Socket errors / closed', `${k.socketErrors} / ${k.connectionsClosed}`],
      ['Heartbeat timeouts', k.heartbeatTimeouts],
      ['Slow-consumer disconnects', k.slowConsumerDisconnects],
      ['Auth failures', k.authFailures],
      ['Internal errors', k.internalErrors],
    ].map(([a, b]) => [a, typeof b === 'number' ? fmtNum(b, 0) : b]),
  );

  fillTable(
    $('#clients'),
    [
      '#',
      'User',
      'Device',
      'Protocol',
      'Transport',
      'IP',
      'Connected',
      'RTT ms',
      'Sent',
      'Received',
      'Frames in/out',
      'Bytes in/out',
      'Queued',
    ],
    m.clients.map((x) => [
      x.id,
      x.user ?? '(not logged in)',
      x.clientName ?? x.device ?? '',
      x.protocol,
      x.transport,
      x.ip,
      fmtDur(x.connectedSec),
      x.rttMs == null ? '–' : fmtNum(x.rttMs, 0),
      x.chatSent,
      x.chatReceived,
      `${x.framesIn} / ${x.framesOut}`,
      `${fmtBytes(x.bytesIn)} / ${fmtBytes(x.bytesOut)}`,
      fmtBytes(x.queuedBytes),
    ]),
  );
}

async function loadDbRows() {
  try {
    const rows = await fetch('/api/debug/messages?limit=15').then((r) => r.json());
    fillTable(
      $('#dbrows'),
      ['id', 'conv', 'seq', 'sender', 'kind', 'encrypted', 'body', 'ciphertext (base64)', 'nonce'],
      rows.map((x) => {
        const enc = document.createElement('span');
        enc.textContent = x.encrypted ? '🔒 yes' : 'no';
        if (x.encrypted) enc.className = 'enc';
        return [
          x.id,
          x.conversation_id,
          x.seq,
          x.sender ?? 'system',
          x.kind,
          enc,
          x.body ?? 'NULL',
          x.ciphertext
            ? `${x.ciphertext.slice(0, 48)}${x.ciphertext.length > 48 ? '…' : ''}`
            : 'NULL',
          x.nonce ? `${x.nonce.slice(0, 12)}…` : 'NULL',
        ];
      }),
    );
  } catch {}
}

async function loadDiagnostics() {
  try {
    const list = await fetch('/api/diagnostics').then((r) => r.json());
    fillTable(
      $('#diag'),
      ['Label', 'User', 'Protocol', 'Pings', 'Loss %', 'avg', 'p50', 'p95', 'max', 'jitter', 'IP'],
      list.length
        ? list.map((d) => [
            d.label,
            d.user || d.device,
            d.protocol,
            d.received,
            d.lossPct,
            d.rttMs.avg,
            d.rttMs.p50,
            d.rttMs.p95,
            d.rttMs.max,
            d.jitterMs,
            d.ip,
          ])
        : [
            [
              'No uploads yet — run Settings → Network diagnostics on a phone.',
              '',
              '',
              '',
              '',
              '',
              '',
              '',
              '',
              '',
              '',
            ],
          ],
    );
  } catch {}
}

// ------------------------------------------------------------------ live stream

fetch('/api/info')
  .then((r) => r.json())
  .then((info) => {
    const urls = [...info.lanUrls, info.mdnsUrl].filter(Boolean).join('   ·   ');
    $('#info').textContent =
      `Phones open: ${urls || `http://localhost:${info.ports.http}`}   |   raw TCP (LMP) port ${info.ports.tcp}   |   DB: ${info.db}`;
  })
  .catch(() => {});

const live = $('#live');
const es = new EventSource('/api/metrics/stream');
es.onmessage = (ev) => {
  live.dataset.state = 'live';
  live.textContent = '● live';
  render(JSON.parse(ev.data));
};
es.onerror = () => {
  live.dataset.state = 'down';
  live.textContent = '● server unreachable — retrying';
};

$('#refresh-db').addEventListener('click', loadDbRows);
loadDbRows();
loadDiagnostics();
setInterval(loadDbRows, 3000);
setInterval(loadDiagnostics, 5000);
