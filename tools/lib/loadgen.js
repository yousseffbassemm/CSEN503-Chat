/**
 * loadgen.js — simulated phones for load tests, the scalability benchmark and the soak test.
 *
 * Each SimClient behaves like the real web client where reliability is concerned:
 *  - an outbox: every SEND stays pending until ACKed and is retransmitted (attempt+1) after a
 *    timeout or a reconnect;
 *  - per-conversation seq cursors and a SYNC_REQUEST on every reconnect;
 *  - deduplication by serverMsgId (a message counts as "shown" once).
 * With `chaos`, random clients are killed abruptly (no BYE, like airplane mode) and come back
 * a moment later — the run then verifies that every client ended up with exactly the messages
 * it should have (no loss, no duplication).
 */

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ChatClient } from './nodeClient.js';
import { summarize } from '../../bench/lib/stats.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SimClient {
  constructor(index, opts, shared) {
    this.index = index;
    this.opts = opts;
    this.shared = shared; // {sendTimes: Map, ackLog: []}
    const mix = opts.protocolMix ?? ['json'];
    this.kind = mix[index % mix.length]; // json | lmp | lmp-tcp
    this.username = `${opts.prefix ?? 'sim'}${index}`;
    this.deviceId = `sim-device-${opts.prefix ?? 'sim'}-${index}`;
    this.seen = new Map(); // serverMsgId → message
    this.duplicateFrames = 0;
    this.cursors = new Map(); // conversationId → contiguous lastSeq
    this.pendingSeqs = new Map(); // conversationId → Set of seqs above the cursor
    this.pending = new Map(); // clientMsgId → {conversationId, body, attempt, sentAt}
    this.latencies = [];
    this.ackLatencies = [];
    this.retransmits = 0;
    this.reconnects = 0;
    this.online = false;
  }

  makeClient() {
    const transport = this.kind === 'lmp-tcp' ? 'tcp' : 'ws';
    const protocol = this.kind === 'json' ? 'json' : 'lmp';
    const c = new ChatClient({
      host: this.opts.host,
      httpPort: this.opts.httpPort,
      tcpPort: this.opts.tcpPort,
      protocol,
      transport,
      deviceId: this.deviceId,
    });
    c.on('DELIVER', (f) => this.onMessage(f.payload.message, true));
    c.on('SYNC_RESPONSE', (f) => f.payload.messages.forEach((m) => this.onMessage(m, false)));
    c.on('ACK', (f) => this.onAck(f.payload));
    c.on('close', () => {
      if (this.c === c) this.online = false;
    });
    c.on('error', () => {});
    return c;
  }

  async start() {
    this.c = this.makeClient();
    await this.c.connect();
    await this.c.signIn(this.username, this.opts.password ?? 'loadtest');
    this.token = this.c.token;
    this.userId = this.c.user.id;
    this.online = true;
  }

  /** Advance the contiguous cursor for a conversation. */
  noteSeq(cid, seq) {
    let cur = this.cursors.get(cid) ?? 0;
    if (seq <= cur) return;
    let set = this.pendingSeqs.get(cid);
    if (!set) this.pendingSeqs.set(cid, (set = new Set()));
    set.add(seq);
    while (set.has(cur + 1)) set.delete(++cur);
    this.cursors.set(cid, cur);
  }

  onMessage(m, live) {
    this.noteSeq(m.conversationId, m.seq);
    if (m.kind !== 'text') return;
    if (this.seen.has(m.serverMsgId)) {
      this.duplicateFrames++;
      return;
    }
    this.seen.set(m.serverMsgId, m);
    if (live && m.senderId !== this.userId) {
      const t = this.shared.sendTimes.get(m.clientMsgId);
      if (t !== undefined) this.latencies.push(performance.now() - t);
    }
  }

  onAck(a) {
    const p = this.pending.get(a.clientMsgId);
    if (!p) return;
    this.pending.delete(a.clientMsgId);
    this.ackLatencies.push(performance.now() - p.firstSentAt);
    this.noteSeq(a.conversationId, a.seq);
    if (!a.duplicate || !this.shared.acked.has(a.serverMsgId)) {
      this.shared.acked.set(a.serverMsgId, {
        conversationId: a.conversationId,
        senderId: this.userId,
      });
    }
  }

  transmit(clientMsgId, p) {
    if (!this.online) return;
    try {
      this.c.send('SEND', {
        clientMsgId,
        conversationId: p.conversationId,
        body: p.body,
        clientTs: Date.now(),
        attempt: p.attempt,
      });
      p.sentAt = performance.now();
    } catch {
      this.online = false;
    }
  }

  send(conversationId, body) {
    const clientMsgId = randomUUID();
    const now = performance.now();
    this.shared.sendTimes.set(clientMsgId, now);
    const p = { conversationId, body, attempt: 1, sentAt: 0, firstSentAt: now };
    this.pending.set(clientMsgId, p);
    this.transmit(clientMsgId, p);
  }

  /** Retransmit everything unACKed for longer than `afterMs`. */
  retransmit(afterMs) {
    const now = performance.now();
    for (const [id, p] of this.pending) {
      if (!this.online) return;
      if (p.sentAt === 0 || now - p.sentAt > afterMs) {
        p.attempt = Math.min(255, p.attempt + 1);
        this.retransmits++;
        this.transmit(id, p);
      }
    }
  }

  /** Airplane mode: drop the socket without saying goodbye. */
  kill() {
    this.online = false;
    this.c.destroy();
  }

  /** Back online: new socket, HELLO with the saved token, SYNC from cursors, flush outbox. */
  async revive() {
    const c = this.makeClient();
    await c.connect();
    this.c = c;
    await c.hello(this.token);
    this.online = true;
    this.reconnects++;
    const cursors = Object.fromEntries(this.cursors);
    await c.sync(cursors, undefined, 20000);
    this.retransmit(0);
  }

  async stop() {
    this.online = false;
    await this.c.close().catch(() => {});
  }
}

/**
 * Run a load scenario.
 * @param {object} o
 * @param {string} [o.host]
 * @param {number} o.httpPort
 * @param {number} o.tcpPort
 * @param {number} o.clients number of simulated phones
 * @param {number} o.rate messages per second per client
 * @param {number} o.durationMs sending duration
 * @param {('json'|'lmp'|'lmp-tcp')[]} [o.protocolMix]
 * @param {'pairs'|'group'} [o.topology] pairs: i → (i+1) mod N; group: everyone in one group
 * @param {{intervalMs: number, downMs: number}} [o.chaos] kill/revive random clients
 * @param {string} [o.prefix] username prefix (unique per run on a shared server)
 * @param {(line: string) => void} [o.log]
 */
export async function runLoad(o) {
  const log = o.log ?? (() => {});
  const shared = { sendTimes: new Map(), acked: new Map() };
  const sims = [];
  for (let i = 0; i < o.clients; i++) sims.push(new SimClient(i, o, shared));
  // connect in small batches (100 simultaneous bcrypt logins would just measure bcrypt)
  for (let i = 0; i < sims.length; i += 10)
    await Promise.all(sims.slice(i, i + 10).map((s) => s.start()));
  log(`  ${sims.length} clients connected`);

  // topology → each client's target conversation, and the member list of every conversation
  const members = new Map();
  const target = new Map();
  if (o.topology === 'group' || sims.length === 1) {
    const g = await sims[0].c.createGroup(
      `${o.prefix ?? 'sim'}-group`,
      sims.slice(1).map((s) => s.userId),
    );
    members.set(
      g.conversationId,
      sims.map((s) => s.userId),
    );
    for (const s of sims) target.set(s, g.conversationId);
  } else {
    for (let i = 0; i < sims.length; i++) {
      const peer = sims[(i + 1) % sims.length];
      const conv = await sims[i].c.openDirect(peer.userId);
      members.set(conv.conversationId, [sims[i].userId, peer.userId]);
      target.set(sims[i], conv.conversationId);
    }
  }
  await sleep(300); // let CONV_UPDATEs and system messages settle
  for (const s of sims) {
    s.seen.clear();
    s.latencies.length = 0;
  }

  const retransmitTimer = setInterval(() => sims.forEach((s) => s.retransmit(3000)), 1000);
  let chaosTimer = null;
  let kills = 0;
  if (o.chaos) {
    chaosTimer = setInterval(() => {
      const s = sims[Math.floor(Math.random() * sims.length)];
      if (!s.online) return;
      kills++;
      s.kill();
      setTimeout(
        () => s.revive().catch((err) => log(`  revive failed: ${err.message}`)),
        o.chaos.downMs * (0.5 + Math.random()),
      );
    }, o.chaos.intervalMs);
  }

  // send at a fixed rate per client, staggered so clients do not fire in lock-step
  const t0 = performance.now();
  const interval = 1000 / o.rate;
  let sent = 0;
  const timers = sims.map((s, i) =>
    setTimeout(
      () => {
        s.timer = setInterval(() => {
          if (performance.now() - t0 > o.durationMs) return;
          s.send(target.get(s), `m${sent++} from ${s.username}`);
        }, interval);
      },
      (i / sims.length) * interval,
    ),
  );
  await sleep(o.durationMs + interval);
  timers.forEach(clearTimeout);
  sims.forEach((s) => clearInterval(s.timer));
  if (chaosTimer) clearInterval(chaosTimer);
  const sendWall = (performance.now() - t0) / 1000;

  // drain: wait until every client is online, nothing is pending and all expected messages arrived
  const expectedFor = (s) => {
    let n = 0;
    for (const [, a] of shared.acked)
      if (a.senderId !== s.userId && members.get(a.conversationId)?.includes(s.userId)) n++;
    return n;
  };
  const deadline = Date.now() + (o.drainMs ?? 30000);
  while (Date.now() < deadline) {
    const offline = sims.filter((s) => !s.online);
    for (const s of offline) await s.revive().catch(() => {});
    const done =
      sims.every((s) => s.online && s.pending.size === 0) &&
      sims.every(
        (s) => [...s.seen.values()].filter((m) => m.senderId !== s.userId).length >= expectedFor(s),
      );
    if (done) break;
    await sleep(100);
  }
  clearInterval(retransmitTimer);

  // verification: exactly-once per client
  let missing = 0;
  let extra = 0;
  for (const s of sims) {
    const got = new Set(
      [...s.seen.values()].filter((m) => m.senderId !== s.userId).map((m) => m.serverMsgId),
    );
    for (const [id, a] of shared.acked) {
      const shouldHave =
        a.senderId !== s.userId && members.get(a.conversationId)?.includes(s.userId);
      if (shouldHave && !got.has(id)) missing++;
      if (!shouldHave && got.has(id)) extra++;
    }
  }
  const unacked = sims.reduce((a, s) => a + s.pending.size, 0);
  const result = {
    clients: sims.length,
    topology: o.topology ?? 'pairs',
    protocolMix: o.protocolMix ?? ['json'],
    ratePerClient: o.rate,
    durationSec: Math.round(sendWall * 10) / 10,
    sent: shared.sendTimes.size,
    acked: shared.acked.size,
    unacked,
    expectedDeliveries: sims.reduce((a, s) => a + expectedFor(s), 0),
    missing,
    extra,
    duplicateFramesIgnored: sims.reduce((a, s) => a + s.duplicateFrames, 0),
    retransmits: sims.reduce((a, s) => a + s.retransmits, 0),
    kills,
    reconnects: sims.reduce((a, s) => a + s.reconnects, 0),
    throughputMsgsPerSec: Math.round((shared.acked.size / sendWall) * 10) / 10,
    e2eLatencyMs: summarize(sims.flatMap((s) => s.latencies)),
    ackLatencyMs: summarize(sims.flatMap((s) => s.ackLatencies)),
  };
  result.ok =
    result.missing === 0 &&
    result.extra === 0 &&
    result.unacked === 0 &&
    result.acked === result.sent;
  await Promise.all(sims.map((s) => s.stop()));
  return result;
}
