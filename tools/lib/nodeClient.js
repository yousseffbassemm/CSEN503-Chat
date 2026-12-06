/**
 * nodeClient.js — a programmable chat client for Node (CLI client, tests, load test, benchmarks).
 *
 * Speaks either protocol over either transport:
 *   { protocol: 'json', transport: 'ws' }  → Protocol A, WebSocket text frames
 *   { protocol: 'lmp',  transport: 'ws' }  → Protocol B, WebSocket binary frames
 *   { protocol: 'lmp',  transport: 'tcp' } → Protocol B over a raw TCP byte stream (+ framer)
 * Uses the exact same shared codecs as the server and the browser.
 */

import { EventEmitter } from 'node:events';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import * as jsonCodec from '../../shared/protocol/jsonCodec.js';
import * as binaryCodec from '../../shared/protocol/binaryCodec.js';
import { PROTOCOL_VERSION } from '../../shared/protocol/schema.js';
import { LmpFramer } from '../../server/protocols/framer.js';

export class ChatClient extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} [opts.host]
   * @param {number} opts.httpPort  WebSocket port
   * @param {number} [opts.tcpPort] raw TCP port (transport 'tcp')
   * @param {'json'|'lmp'} [opts.protocol]
   * @param {'ws'|'tcp'} [opts.transport]
   * @param {string} [opts.deviceId]
   */
  constructor(opts) {
    super();
    this.host = opts.host ?? '127.0.0.1';
    this.httpPort = opts.httpPort;
    this.tcpPort = opts.tcpPort;
    this.protocol = opts.protocol ?? 'json';
    this.transport = opts.transport ?? 'ws';
    if (this.transport === 'tcp' && this.protocol !== 'lmp')
      throw new Error('raw TCP speaks LMP only');
    this.codec = this.protocol === 'lmp' ? binaryCodec : jsonCodec;
    this.deviceId = opts.deviceId ?? `node-${randomUUID().slice(0, 8)}`;
    this.outId = 0;
    this.open = false;
    /** Every chat message received via DELIVER or SYNC_RESPONSE, raw (duplicates kept on purpose so tests can detect them). */
    this.received = [];
    /** Frames by type (for assertions / debugging). */
    this.byType = new Map();
    this.waiters = [];
    this.user = null;
    this.token = null;
    this.helloAck = null;
    this.bytesOut = 0;
    this.bytesIn = 0;
  }

  /** Open the socket. Resolves once connected. */
  connect() {
    return new Promise((resolve, reject) => {
      if (this.transport === 'tcp') {
        const sock = net.connect(this.tcpPort, this.host);
        sock.setNoDelay(true);
        const framer = new LmpFramer();
        sock.once('connect', () => {
          this.open = true;
          resolve();
        });
        sock.once('error', (err) => (this.open ? this.emit('error', err) : reject(err)));
        sock.on('data', (chunk) => {
          let frames;
          try {
            frames = framer.push(chunk);
          } catch (err) {
            this.emit('protocolError', err);
            sock.destroy();
            return;
          }
          for (const f of frames) this.onRaw(f);
        });
        sock.on('close', () => this.onClosed());
        this.sock = sock;
        this.write = (bytes) => sock.write(bytes);
      } else {
        const sub = this.protocol === 'lmp' ? 'lmp.v1' : 'json.v1';
        const ws = new WebSocket(`ws://${this.host}:${this.httpPort}/ws`, [sub], {
          perMessageDeflate: false,
        });
        ws.binaryType = 'nodebuffer';
        ws.once('open', () => {
          this.open = true;
          resolve();
        });
        ws.once('error', (err) => (this.open ? this.emit('error', err) : reject(err)));
        ws.on('error', () => {});
        ws.on('message', (data, isBinary) => this.onRaw(isBinary ? data : data.toString('utf8')));
        ws.on('close', () => this.onClosed());
        this.ws = ws;
        this.write = (data) => ws.send(data);
      }
    });
  }

  onClosed() {
    if (!this.open && this.closed) return;
    this.open = false;
    this.closed = true;
    for (const w of this.waiters) w.reject(new Error('connection closed'));
    this.waiters = [];
    this.emit('close');
  }

  onRaw(data) {
    this.bytesIn += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    let frame;
    try {
      frame = this.codec.decode(data);
    } catch (err) {
      this.emit('protocolError', err);
      return;
    }
    frame.receivedAt = Date.now();
    this.onFrame(frame);
  }

  onFrame(frame) {
    const { type, payload } = frame;
    if (!this.byType.has(type)) this.byType.set(type, []);
    this.byType.get(type).push(frame);
    if (type === 'PING')
      this.send('PONG', { t0: payload.t0, t1: frame.receivedAt, t2: Date.now() });
    if (type === 'DELIVER')
      this.received.push({ ...payload.message, via: 'deliver', at: frame.receivedAt });
    if (type === 'SYNC_RESPONSE') {
      for (const m of payload.messages)
        this.received.push({ ...m, via: 'sync', at: frame.receivedAt });
    }
    this.emit('frame', frame);
    this.emit(type, frame);
    this.waiters = this.waiters.filter((w) => {
      if (w.type !== type || !w.pred(frame)) return true;
      clearTimeout(w.timer);
      w.resolve(frame);
      return false;
    });
  }

  /** Encode and send a frame; returns the frame id. */
  send(type, payload) {
    if (!this.open) throw new Error('not connected');
    const id = (this.outId = (this.outId + 1) >>> 0);
    const data = this.codec.encode({ type, id, ts: Date.now(), payload });
    this.bytesOut += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    this.write(data);
    return id;
  }

  /** Send raw bytes/text, bypassing the codec (tests for malformed input). */
  sendRaw(data) {
    this.write(data);
  }

  /**
   * Wait for the next frame of `type` matching `pred`.
   * The returned promise has a `cancel()` method that removes the waiter.
   */
  waitFor(type, pred = () => true, timeoutMs = 5000) {
    let w;
    const p = new Promise((resolve, reject) => {
      w = { type, pred, resolve, reject };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`timeout waiting for ${type}`));
      }, timeoutMs);
      w.timer.unref?.();
      this.waiters.push(w);
    });
    p.cancel = () => {
      clearTimeout(w.timer);
      this.waiters = this.waiters.filter((x) => x !== w);
    };
    return p;
  }

  /**
   * Send `type` and wait for a reply of `replyType` (optionally matching). An ERROR frame
   * whose refId names this request rejects the promise instead.
   */
  async request(type, payload, replyType, pred = () => true, timeoutMs = 5000) {
    const id = this.send(type, payload);
    const reply = this.waitFor(replyType, (f) => pred(f, id), timeoutMs);
    const err = this.waitFor(
      'ERROR',
      (f) => f.payload.refId === undefined || f.payload.refId === id,
      timeoutMs,
    );
    const errP = err.then(
      (f) =>
        Promise.reject(
          Object.assign(new Error(`${f.payload.name}: ${f.payload.message}`), { frame: f }),
        ),
      () => new Promise(() => {}),
    );
    try {
      return await Promise.race([reply, errP]);
    } finally {
      reply.cancel();
      err.cancel();
    }
  }

  async register(username, password) {
    const r = await this.request('AUTH_REGISTER', { username, password }, 'AUTH_RESULT');
    if (!r.payload.ok) throw new Error(r.payload.error);
    this.token = r.payload.token;
    return r.payload;
  }

  async login(username, password) {
    const r = await this.request('AUTH_LOGIN', { username, password }, 'AUTH_RESULT');
    if (!r.payload.ok) throw new Error(r.payload.error);
    this.token = r.payload.token;
    return r.payload;
  }

  /** Authenticate this connection with a session token. */
  async hello(token = this.token) {
    this.token = token;
    const r = await this.request(
      'HELLO',
      {
        token,
        deviceId: this.deviceId,
        protocolVersion: PROTOCOL_VERSION,
        clientName: `node-${this.protocol}-${this.transport}`,
      },
      'HELLO_ACK',
    );
    this.helloAck = r.payload;
    this.user = { id: r.payload.userId, username: r.payload.username };
    return r.payload;
  }

  /** Register-or-login, then HELLO. */
  async signIn(username, password) {
    try {
      await this.register(username, password);
    } catch {
      await this.login(username, password);
    }
    return this.hello();
  }

  /**
   * Send a chat message and resolve with its ACK payload.
   * @param {number} conversationId
   * @param {string|{ciphertext:string, nonce:string}} body
   */
  async sendMessage(
    conversationId,
    body,
    { clientMsgId = randomUUID(), attempt, timeoutMs = 5000 } = {},
  ) {
    const payload = { clientMsgId, conversationId, clientTs: Date.now() };
    if (typeof body === 'string') payload.body = body;
    else Object.assign(payload, body);
    if (attempt) payload.attempt = attempt;
    const ack = this.waitFor('ACK', (f) => f.payload.clientMsgId === clientMsgId, timeoutMs);
    this.send('SEND', payload);
    return (await ack).payload;
  }

  /** Open (or create) the direct conversation with a user; resolves with the conversation. */
  async openDirect(peerUserId) {
    const f = await this.request(
      'DIRECT_OPEN',
      { peerUserId },
      'CONV_UPDATE',
      (fr, id) => fr.payload.requestId === id,
    );
    return f.payload.conversation;
  }

  async createGroup(name, memberIds) {
    const f = await this.request(
      'GROUP_CREATE',
      { name, memberIds },
      'CONV_UPDATE',
      (fr, id) => fr.payload.requestId === id,
    );
    return f.payload.conversation;
  }

  /** SYNC_REQUEST and resolve when the final (done) frame arrives. */
  async sync(cursors, scope, timeoutMs = 10000) {
    const payload = {
      cursors: Object.entries(cursors).map(([c, s]) => ({ conversationId: Number(c), lastSeq: s })),
    };
    if (scope) payload.scope = scope;
    return this.request(
      'SYNC_REQUEST',
      payload,
      'SYNC_RESPONSE',
      (f, id) => f.payload.done && f.payload.requestId === id,
      timeoutMs,
    );
  }

  /** Measure one round trip with PING/PONG. */
  async ping() {
    const t0 = Date.now();
    const p0 = performance.now();
    const f = await this.request('PING', { t0 }, 'PONG', (fr) => fr.payload.t0 === t0);
    return { rtt: performance.now() - p0, pong: f.payload };
  }

  /** Graceful close (BYE + close handshake). */
  async close() {
    if (!this.open) return;
    try {
      this.send('BYE', { reason: 'client done' });
    } catch {}
    await new Promise((resolve) => {
      this.once('close', resolve);
      if (this.ws) this.ws.close(1000);
      else this.sock.end();
      setTimeout(resolve, 1000).unref();
    });
  }

  /** Abrupt disconnect (simulates a phone losing Wi-Fi / app killed): no BYE, no FIN handshake. */
  destroy() {
    if (this.ws) this.ws.terminate();
    if (this.sock) this.sock.destroy();
  }
}

/** Poll until `fn()` is truthy (or throw after timeout). */
export async function waitUntil(fn, timeoutMs = 5000, stepMs = 10) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitUntil: timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
