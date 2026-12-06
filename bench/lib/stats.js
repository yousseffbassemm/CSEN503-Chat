/**
 * stats.js — summary statistics for benchmark samples.
 */
export function summarize(samples) {
  if (!samples.length)
    return { n: 0, avg: null, min: null, p50: null, p95: null, p99: null, max: null };
  const s = [...samples].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  const r = (v) => Math.round(v * 1000) / 1000;
  return {
    n: s.length,
    avg: r(s.reduce((a, b) => a + b, 0) / s.length),
    min: r(s[0]),
    p50: r(pct(50)),
    p95: r(pct(95)),
    p99: r(pct(99)),
    max: r(s[s.length - 1]),
  };
}

export const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Write rows (array of flat objects) as CSV. */
export function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) =>
    v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  return (
    [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n') + '\n'
  );
}
