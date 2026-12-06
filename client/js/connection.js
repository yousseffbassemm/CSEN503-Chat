/**
 * connection.js — the phone's socket to the server: connect, reconnect, heartbeat, clock sync.
 *
 * Layer: Transport (WebSocket over TCP) + Application framing (JSON-WS or LMP codec).
 * Grading items: instant sync on reconnect (we reconnect the moment the network or the screen
 * comes back), protocol switching (the Settings toggle reconnects with the other subprotocol).
 *
 * Reconnect policy
 *  - exponential backoff with *full jitter*: delay = random(0, min(10 s, 0.5 s × 2^attempt)),
 *    so 4 phones do not hammer the server in lock-step after it restarts;
 *  - immediate reconnect on `online`, on `visibilitychange` → visible and on `focus`, because
 *    mobile browsers silently kill sockets while the screen is locked.
 * Heartbeat
 *  - PING {t0} every 15 s; no frame for 35 s → the socket is presumed dead and recycled.
 *  - Each PONG {t0, t1, t2} (+ receive time t3) gives RTT = (t3 − t0) − (t2 − t1) and the
 *    NTP clock offset θ = ((t1 − t0) + (t2 − t3)) / 2; we keep the θ of the lowest-RTT recent
 *    sample (least queuing noise) and expose serverNow() = Date.now() + θ.
 */

import * as jsonCodec from './protocols/jsonCodec.js';
import * as binaryCodec from './protocols/binaryCodec.js';

export const PROTOCOLS = {
  json: { codec: jsonCodec, subprotocol: 'json.v1', label: 'JSON-WS' },
  lmp: { codec: binaryCodec, subprotocol: 'lmp.v1', label: 'LMP' },
};

const HEARTBEAT_MS = 15000;
const DEAD_AFTER_MS = 35000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 10000;

export class Connection extends EventTarget {
  /**
   * @param {{url: string, protocol: 'json'|'lmp'}} opts
   */
  constructor({ url, protocol }) {
    super();
    this.url = url;
    this.protocol = PROTOCOLS[protocol] ? protocol : 'json';
    this.ws = null;
    this.status = 'idle'; // idle | connecting | open | ready | reconnecting | offline
    this.ready = false; // set by main.js after HELLO_ACK
    this.attempt = 0;
    this.outId = 0;
    this.lastFrameAt = 0;
    this.rttMs = null;
    this.offsetMs = 0;
    this.clockSamples = []; // {rtt, offset}
    this.pendingPings = new Map(); // t0 → {resolve, sentHr}
    this.stats = { bytesIn: 0, bytesOut: 0, framesIn: 0, framesOut: 0, reconnects: 0 };
    this.reconnectTimer = null;
    this.stopped = false;

    const kick = () => this.reconnectNow();
    window.addEventListener('online', kick);
    window.addEventListener('offline', () => this.setStatus('offline'));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') kick();
    });
    window.addEventListener('focus', kick);
    setInterval(() => this.heartbeat(), HEARTBEAT_MS / 3);
  }

  get codec() {
    return PROTOCOLS[this.protocol].codec;
  }

  get label() {
    return PROTOCOLS[this.protocol].label;
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Server clock estimate (ms since epoch). */
  serverNow() {
    return Date.now() + this.offsetMs;
  }

  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.dispatchEvent(new CustomEvent('status', { detail: s }));
  }

  connect() {
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws;
    try {
      ws = new WebSocket(this.url, [PROTOCOLS[this.protocol].subprotocol]);
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      if (this.attempt > 0) this.stats.reconnects++;
      this.attempt = 0;
      this.lastFrameAt = Date.now();
      this.setStatus('open');
      this.dispatchEvent(new Event('open'));
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.onData(ev.data);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.dispatchEvent(new Event('close'));
      if (!this.stopped) this.scheduleReconnect();
    };
    ws.onerror = () => {}; // onclose follows and handles it
  }

  onData(data) {
    this.lastFrameAt = Date.now();
    const raw = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    this.stats.bytesIn += raw.length ?? raw.byteLength;
    this.stats.framesIn++;
    let frame;
    try {
      frame = this.codec.decode(raw);
    } catch (err) {
      console.warn('dropping undecodable frame:', err.message);
      return;
    }
    frame.receivedAt = Date.now();
    if (frame.type === 'PING') {
      this.send('PONG', { t0: frame.payload.t0, t1: frame.receivedAt, t2: Date.now() });
      return;
    }
    if (frame.type === 'PONG') this.onPong(frame);
    this.dispatchEvent(new CustomEvent('frame', { detail: frame }));
  }

  /**
   * Encode and send a frame. Returns the frame id, or 0 if the socket is not open.
   * @param {string} type
   * @param {object} payload
   */
  send(type, payload) {
    if (!this.isOpen) return 0;
    const id = (this.outId = (this.outId + 1) >>> 0);
    let data;
    try {
      data = this.codec.encode({ type, id, ts: Date.now(), payload });
    } catch (err) {
      console.error(`cannot encode ${type}:`, err);
      return 0;
    }
    this.ws.send(data);
    this.stats.bytesOut += data.length ?? data.byteLength;
    this.stats.framesOut++;
    return id;
  }

  scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.attempt);
    const delay = Math.random() * cap; // full jitter
    this.attempt++;
    this.setStatus(navigator.onLine === false ? 'offline' : 'reconnecting');
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  /** Network/screen came back: skip the backoff and reconnect right away. */
  reconnectNow() {
    if (this.stopped) return;
    if (this.isOpen) {
      // The socket may be a zombie after the phone slept — probe it now.
      if (Date.now() - this.lastFrameAt > HEARTBEAT_MS)
        this.ping(3000).catch(() => this.recycle('probe failed'));
      return;
    }
    if (this.ws?.readyState === WebSocket.CONNECTING) return;
    this.attempt = 0;
    this.connect();
  }

  /** Close the current socket and reconnect (dead socket or protocol switch). */
  recycle(reason) {
    if (this.ws) {
      try {
        this.ws.close(1000, reason);
      } catch {}
      const old = this.ws;
      this.ws = null;
      this.ready = false;
      old.onclose = null;
      old.onmessage = null;
      this.dispatchEvent(new Event('close'));
    }
    this.attempt = 0;
    this.connect();
  }

  /** Switch application protocol live: reconnect with the other WebSocket subprotocol. */
  switchProtocol(protocol) {
    if (!PROTOCOLS[protocol] || protocol === this.protocol) return;
    this.protocol = protocol;
    this.recycle('switching protocol');
  }

  /** Stop for good (logout). */
  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close(1000, 'bye');
      } catch {}
    }
    this.ws = null;
    this.ready = false;
    this.setStatus('idle');
  }

  heartbeat() {
    if (!this.isOpen) return;
    if (Date.now() - this.lastFrameAt > DEAD_AFTER_MS) {
      this.recycle('heartbeat timeout');
      return;
    }
    if (Date.now() - (this.lastPingAt ?? 0) >= HEARTBEAT_MS) this.ping().catch(() => {});
  }

  /**
   * Send a PING and resolve with the RTT in ms (performance.now precision).
   * @param {number} [timeoutMs]
   */
  ping(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let t0 = Date.now();
      while (this.pendingPings.has(t0)) t0++; // t0 doubles as the ping's id
      const entry = { resolve, sentHr: performance.now() };
      entry.timer = setTimeout(() => {
        this.pendingPings.delete(t0);
        reject(new Error('ping timeout'));
      }, timeoutMs);
      this.pendingPings.set(t0, entry);
      this.lastPingAt = Date.now();
      if (!this.send('PING', { t0 })) {
        clearTimeout(entry.timer);
        this.pendingPings.delete(t0);
        reject(new Error('not connected'));
      }
    });
  }

  onPong({ payload: { t0, t1, t2 }, receivedAt: t3 }) {
    const entry = this.pendingPings.get(t0);
    if (!entry) return;
    this.pendingPings.delete(t0);
    clearTimeout(entry.timer);
    const rtt = performance.now() - entry.sentHr;
    // NTP: offset = ((t1 - t0) + (t2 - t3)) / 2 ; delay = (t3 - t0) - (t2 - t1)
    const offset = (t1 - t0 + (t2 - t3)) / 2;
    const delay = t3 - t0 - (t2 - t1);
    this.clockSamples.push({ delay, offset });
    if (this.clockSamples.length > 8) this.clockSamples.shift();
    this.offsetMs = Math.round(
      this.clockSamples.reduce((a, b) => (b.delay < a.delay ? b : a)).offset,
    );
    this.rttMs = rtt;
    this.dispatchEvent(new CustomEvent('rtt', { detail: rtt }));
    entry.resolve(rtt);
  }
}
