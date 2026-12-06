/**
 * svg.js — tiny SVG chart renderer for benchmark figures (no dependencies).
 *
 * Light theme only (figures are printed in the report). Categorical colours in a fixed order
 * (validated for colour-vision deficiency); every chart has a legend when it has ≥ 2 series,
 * thin marks, a recessive grid, value labels where they fit, and one y-axis only.
 */

const SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300'];
const INK = '#0b0b0b';
const INK2 = '#52514e';
const GRID = '#e6e5e0';
const FONT = "font-family='system-ui, -apple-system, Segoe UI, Roboto, sans-serif'";

const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const fmt = (v) =>
  Math.abs(v) >= 100
    ? Math.round(v).toLocaleString('en-US')
    : Math.abs(v) >= 10
      ? v.toFixed(1)
      : v.toFixed(2);

function frame(w, h, title, yLabel, body, legend) {
  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${w} ${h}' width='${w}' height='${h}' ${FONT}>
<rect width='${w}' height='${h}' fill='#ffffff'/>
<text x='12' y='20' font-size='14' font-weight='700' fill='${INK}'>${esc(title)}</text>
${yLabel ? `<text x='12' y='36' font-size='11' fill='${INK2}'>${esc(yLabel)}</text>` : ''}
${legend}
${body}
</svg>`;
}

/** Legend on its own row under the title (never collides with the title). */
function legendSvg(names, _w, kind) {
  if (names.length < 2) return '';
  let x = 12;
  const items = [];
  names.forEach((name, i) => {
    const key =
      kind === 'line'
        ? `<line x1='${x}' y1='52' x2='${x + 14}' y2='52' stroke='${SERIES[i]}' stroke-width='2'/>`
        : `<rect x='${x}' y='46' width='12' height='12' rx='2' fill='${SERIES[i]}'/>`;
    items.push(
      `${key}<text x='${x + 18}' y='56' font-size='11' fill='${INK2}'>${esc(name)}</text>`,
    );
    x += name.length * 6.6 + 34;
  });
  return items.join('\n');
}

/**
 * Grouped bar chart.
 * @param {{title: string, yLabel?: string, categories: string[], series: {name: string, values: number[]}[], width?: number, height?: number, unit?: string}} o
 */
export function barChart(o) {
  const w = o.width ?? 640;
  const h = o.height ?? 320;
  const pad = { l: 56, r: 16, t: o.series.length > 1 ? 72 : 50, b: 40 };
  const max = niceMax(Math.max(...o.series.flatMap((s) => s.values)));
  const pw = w - pad.l - pad.r;
  const ph = h - pad.t - pad.b;
  const groupW = pw / o.categories.length;
  const gap = 2;
  const barW = Math.min(46, (groupW * 0.72) / o.series.length);
  const y = (v) => pad.t + ph - (v / max) * ph;
  const parts = [];
  for (let k = 0; k <= 4; k++) {
    const v = (max / 4) * k;
    parts.push(
      `<line x1='${pad.l}' x2='${w - pad.r}' y1='${y(v)}' y2='${y(v)}' stroke='${GRID}'/>`,
    );
    parts.push(
      `<text x='${pad.l - 6}' y='${y(v) + 4}' font-size='10' text-anchor='end' fill='${INK2}'>${fmt(v)}</text>`,
    );
  }
  const totalBars = o.categories.length * o.series.length;
  o.categories.forEach((cat, ci) => {
    const gx = pad.l + ci * groupW + (groupW - (barW + gap) * o.series.length) / 2;
    o.series.forEach((s, si) => {
      const v = s.values[ci];
      if (v == null) return;
      const x = gx + si * (barW + gap);
      parts.push(
        `<rect x='${x}' y='${y(v)}' width='${barW}' height='${Math.max(0, pad.t + ph - y(v))}' rx='2' fill='${SERIES[si]}'><title>${esc(`${cat} · ${s.name}: ${fmt(v)}${o.unit ?? ''}`)}</title></rect>`,
      );
      if (totalBars <= 16)
        parts.push(
          `<text x='${x + barW / 2}' y='${y(v) - 4}' font-size='10' text-anchor='middle' fill='${INK}'>${fmt(v)}</text>`,
        );
    });
    parts.push(
      `<text x='${pad.l + ci * groupW + groupW / 2}' y='${h - pad.b + 16}' font-size='11' text-anchor='middle' fill='${INK2}'>${esc(cat)}</text>`,
    );
  });
  if (o.xLabel)
    parts.push(
      `<text x='${pad.l + pw / 2}' y='${h - 6}' font-size='11' text-anchor='middle' fill='${INK2}'>${esc(o.xLabel)}</text>`,
    );
  parts.push(
    `<line x1='${pad.l}' x2='${w - pad.r}' y1='${pad.t + ph}' y2='${pad.t + ph}' stroke='${INK2}'/>`,
  );
  return frame(
    w,
    h,
    o.title,
    o.yLabel,
    parts.join('\n'),
    legendSvg(
      o.series.map((s) => s.name),
      w,
      'bar',
    ),
  );
}

/**
 * Line chart over a numeric or categorical x.
 * @param {{title: string, yLabel?: string, x: (number|string)[], xLabel?: string, series: {name: string, values: number[]}[], width?: number, height?: number, logX?: boolean}} o
 */
export function lineChart(o) {
  const w = o.width ?? 640;
  const h = o.height ?? 320;
  const pad = { l: 56, r: 70, t: o.series.length > 1 ? 72 : 50, b: 40 };
  const max = niceMax(Math.max(...o.series.flatMap((s) => s.values.filter((v) => v != null))));
  const pw = w - pad.l - pad.r;
  const ph = h - pad.t - pad.b;
  const n = o.x.length;
  const x = (i) => pad.l + (n === 1 ? pw / 2 : (i / (n - 1)) * pw);
  const y = (v) => pad.t + ph - (v / max) * ph;
  const parts = [];
  for (let k = 0; k <= 4; k++) {
    const v = (max / 4) * k;
    parts.push(
      `<line x1='${pad.l}' x2='${w - pad.r}' y1='${y(v)}' y2='${y(v)}' stroke='${GRID}'/>`,
    );
    parts.push(
      `<text x='${pad.l - 6}' y='${y(v) + 4}' font-size='10' text-anchor='end' fill='${INK2}'>${fmt(v)}</text>`,
    );
  }
  o.x.forEach((xv, i) =>
    parts.push(
      `<text x='${x(i)}' y='${h - pad.b + 16}' font-size='11' text-anchor='middle' fill='${INK2}'>${esc(xv)}</text>`,
    ),
  );
  if (o.xLabel)
    parts.push(
      `<text x='${pad.l + pw / 2}' y='${h - 6}' font-size='11' text-anchor='middle' fill='${INK2}'>${esc(o.xLabel)}</text>`,
    );
  const ends = [];
  o.series.forEach((s, si) => {
    const pts = s.values.map((v, i) => (v == null ? null : [x(i), y(v)])).filter(Boolean);
    parts.push(
      `<polyline fill='none' stroke='${SERIES[si]}' stroke-width='2' stroke-linejoin='round' points='${pts.map((p) => p.join(',')).join(' ')}'/>`,
    );
    s.values.forEach((v, i) => {
      if (v == null) return;
      parts.push(
        `<circle cx='${x(i)}' cy='${y(v)}' r='3.5' fill='${SERIES[si]}' stroke='#ffffff' stroke-width='1.5'><title>${esc(`${o.x[i]} · ${s.name}: ${fmt(v)}`)}</title></circle>`,
      );
    });
    const last = s.values.length - 1;
    if (s.values[last] != null)
      ends.push({ y: y(s.values[last]), text: `${fmt(s.values[last])}`, si });
  });
  ends.sort((a, b) => a.y - b.y);
  let prev = -Infinity;
  for (const e of ends) {
    const yy = Math.max(e.y + 4, prev + 12);
    prev = yy;
    parts.push(
      `<text x='${x(n - 1) + 8}' y='${yy}' font-size='10' fill='${INK}'>${esc(e.text)}</text>`,
    );
  }
  parts.push(
    `<line x1='${pad.l}' x2='${w - pad.r}' y1='${pad.t + ph}' y2='${pad.t + ph}' stroke='${INK2}'/>`,
  );
  return frame(
    w,
    h,
    o.title,
    o.yLabel,
    parts.join('\n'),
    legendSvg(
      o.series.map((s) => s.name),
      w,
      'line',
    ),
  );
}
