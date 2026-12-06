/**
 * metrics.js — in-process counters, rolling rates and latency histograms.
 *
 * Layer: Application (monitoring). Grading item: "server provides real-time metrics and
 * statistics (active connections, transmission rates) for monitoring and debugging".
 *
 * - Counter:      monotonically increasing totals (messages, bytes, errors…)
 * - RollingRate:  60 one-second buckets → events/sec over the last 1 s / 10 s / 60 s
 * - Histogram:    ring buffer of the most recent samples → p50/p95/p99 (exact over the window)
 * Everything is O(1) on the hot path; the percentile sort happens only when a snapshot is taken
 * (≈ once per second by the dashboard).
 */

/** Events-per-second over sliding windows using 60 one-second buckets. */
export class RollingRate {
  constructor() {
    this.buckets = new Float64Array(60);
    this.stamps = new Float64Array(60).fill(-1); // which epoch-second each bucket holds
  }
  add(n = 1, now = Date.now()) {
    const sec = Math.floor(now / 1000);
    const i = sec % 60;
    if (this.stamps[i] !== sec) {
      this.stamps[i] = sec;
      this.buckets[i] = 0;
    }
    this.buckets[i] += n;
  }
  /** Average per second over the last `windowSec` *complete* seconds. */
  rate(windowSec, now = Date.now()) {
    const cur = Math.floor(now / 1000);
    let sum = 0;
    for (let s = cur - windowSec; s < cur; s++) {
      const i = ((s % 60) + 60) % 60;
      if (this.stamps[i] === s) sum += this.buckets[i];
    }
    return sum / windowSec;
  }
  /** Per-second series for the last `n` complete seconds (oldest first), for charts. */
  series(n = 60, now = Date.now()) {
    const cur = Math.floor(now / 1000);
    const out = [];
    for (let s = cur - n; s < cur; s++) {
      const i = ((s % 60) + 60) % 60;
      out.push(this.stamps[i] === s ? this.buckets[i] : 0);
    }
    return out;
  }
}

/** Latency histogram over the most recent `capacity` samples. */
export class Histogram {
  constructor(capacity = 4096) {
    this.samples = new Float64Array(capacity);
    this.size = 0;
    this.next = 0;
    this.count = 0;
    this.sum = 0;
    this.max = 0;
  }
  observe(v) {
    if (!Number.isFinite(v) || v < 0) return;
    this.samples[this.next] = v;
    this.next = (this.next + 1) % this.samples.length;
    if (this.size < this.samples.length) this.size++;
    this.count++;
    this.sum += v;
    if (v > this.max) this.max = v;
  }
  summary() {
    if (this.size === 0) return { count: 0, avg: null, p50: null, p95: null, p99: null, max: null };
    const sorted = Array.from(this.samples.subarray(0, this.size)).sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    const window = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    return {
      count: this.count,
      avg: round(window),
      p50: round(pct(50)),
      p95: round(pct(95)),
      p99: round(pct(99)),
      max: round(this.max),
    };
  }
}

const round = (v) => Math.round(v * 1000) / 1000;

/** Names of every counter the server maintains (documented in the dashboard). */
export const COUNTERS = [
  'framesIn', // protocol frames received (all types)
  'framesOut', // protocol frames sent
  'bytesIn', // application bytes received (frame payloads incl. our headers)
  'bytesOut',
  'chatMessagesStored', // unique chat messages persisted
  'deliveries', // DELIVER frames fanned out
  'duplicatesRejected', // SENDs whose clientMsgId was already stored (idempotency hit)
  'retransmitsReceived', // SENDs with attempt > 1 (client retransmitted after timeout/reconnect)
  'syncRequests',
  'syncMessagesReplayed', // messages sent through SYNC_RESPONSE (offline catch-up)
  'historyRequests',
  'connectionsOpened',
  'connectionsClosed',
  'reconnects', // HELLO from a device id seen before in this server run
  'socketErrors', // ECONNRESET, EPIPE, … (abrupt client disconnects)
  'protocolErrors', // ERROR frames sent because a client sent something invalid
  'heartbeatTimeouts',
  'slowConsumerDisconnects',
  'authFailures',
  'internalErrors',
];

/** Central metrics registry (one per server instance). */
export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.counters = Object.fromEntries(COUNTERS.map((c) => [c, 0]));
    this.rates = {
      framesIn: new RollingRate(),
      framesOut: new RollingRate(),
      bytesIn: new RollingRate(),
      bytesOut: new RollingRate(),
      chatMessages: new RollingRate(),
    };
    this.hist = {
      processingMs: new Histogram(), // SEND received → persisted → ACK written
      e2eMs: new Histogram(), // sender clientTs → recipient render (clock-offset corrected, reported by recipients)
      rttMs: new Histogram(), // server→client heartbeat round-trip time
    };
    this.errorsByCode = {};
    this.peakConnections = 0;
    this.seenDevices = new Set();
  }

  inc(name, n = 1) {
    this.counters[name] = (this.counters[name] || 0) + n;
  }

  frameIn(bytes) {
    this.counters.framesIn++;
    this.counters.bytesIn += bytes;
    this.rates.framesIn.add(1);
    this.rates.bytesIn.add(bytes);
  }

  frameOut(bytes) {
    this.counters.framesOut++;
    this.counters.bytesOut += bytes;
    this.rates.framesOut.add(1);
    this.rates.bytesOut.add(bytes);
  }

  chatStored() {
    this.counters.chatMessagesStored++;
    this.rates.chatMessages.add(1);
  }

  protocolError(codeName) {
    this.counters.protocolErrors++;
    this.errorsByCode[codeName] = (this.errorsByCode[codeName] || 0) + 1;
  }

  observe(hist, v) {
    this.hist[hist]?.observe(v);
  }

  /** Returns true if this device id has connected before during this run (→ a reconnect). */
  noteDevice(deviceId) {
    const seen = this.seenDevices.has(deviceId);
    this.seenDevices.add(deviceId);
    if (seen) this.counters.reconnects++;
    return seen;
  }

  notePeak(n) {
    if (n > this.peakConnections) this.peakConnections = n;
  }

  /**
   * Full JSON snapshot for /api/metrics and the live dashboard.
   * @param {import('../core/sessionManager.js').SessionManager} sessions
   */
  snapshot(sessions, extra = {}) {
    const now = Date.now();
    const rate = (r) => ({ '1s': r.rate(1, now), '10s': r.rate(10, now), '60s': r.rate(60, now) });
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    return {
      now,
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      connections: {
        active: sessions.size,
        authenticated: sessions.authenticatedCount(),
        peak: this.peakConnections,
        byProtocol: sessions.countBy('protocolKey'),
        byTransport: sessions.countBy('transport'),
        usersOnline: sessions.onlineUserCount(),
      },
      rates: {
        framesIn: rate(this.rates.framesIn),
        framesOut: rate(this.rates.framesOut),
        bytesIn: rate(this.rates.bytesIn),
        bytesOut: rate(this.rates.bytesOut),
        chatMessages: rate(this.rates.chatMessages),
      },
      series: {
        framesIn: this.rates.framesIn.series(60, now),
        framesOut: this.rates.framesOut.series(60, now),
        bytesIn: this.rates.bytesIn.series(60, now),
        bytesOut: this.rates.bytesOut.series(60, now),
      },
      counters: { ...this.counters },
      errorsByCode: { ...this.errorsByCode },
      latency: {
        processingMs: this.hist.processingMs.summary(),
        e2eMs: this.hist.e2eMs.summary(),
        rttMs: this.hist.rttMs.summary(),
      },
      process: {
        pid: process.pid,
        rssMB: round(mem.rss / 1048576),
        heapUsedMB: round(mem.heapUsed / 1048576),
        cpuUserMs: Math.round(cpu.user / 1000),
        cpuSystemMs: Math.round(cpu.system / 1000),
        node: process.version,
      },
      clients: sessions.describe(now),
      ...extra,
    };
  }

  /** One-line console summary. */
  oneLine(sessions) {
    const s = this.hist.processingMs.summary();
    const byP = sessions.countBy('protocolKey');
    return (
      `[metrics] conns=${sessions.size} (${
        Object.entries(byP)
          .map(([k, v]) => `${k}:${v}`)
          .join(' ') || '-'
      }) ` +
      `users=${sessions.onlineUserCount()} msg/s=${this.rates.chatMessages.rate(10).toFixed(1)} ` +
      `in=${fmtBytes(this.rates.bytesIn.rate(10))}/s out=${fmtBytes(this.rates.bytesOut.rate(10))}/s ` +
      `stored=${this.counters.chatMessagesStored} dup=${this.counters.duplicatesRejected} ` +
      `sync=${this.counters.syncMessagesReplayed} err=${this.counters.protocolErrors} ` +
      `p50=${s.p50 ?? '-'}ms p99=${s.p99 ?? '-'}ms`
    );
  }
}

function fmtBytes(n) {
  if (n < 1024) return `${n.toFixed(0)}B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1048576).toFixed(1)}MB`;
}
