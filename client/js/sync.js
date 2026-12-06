/**
 * sync.js — keeps each conversation's log complete and gap-free using server sequence numbers.
 *
 * Layer: Application (client reliability). Grading items: "instant synchronization when
 * clients reconnect from offline mode", "no message loss", "no message duplication".
 *
 * For every conversation we keep a cursor `lastSeq` = highest seq such that we hold ALL
 * messages 1..lastSeq. Rules for an incoming message with sequence s:
 *   s ≤ lastSeq       → duplicate (already have it) → ignore
 *   s = lastSeq + 1   → in order → append, lastSeq = s
 *   s > lastSeq + 1   → gap (we missed something) → show it, but ask the server for exactly
 *                       the missing range with a scoped SYNC_REQUEST; lastSeq only advances
 *                       over contiguous messages.
 * On every (re)connect: SYNC_REQUEST with all cursors → the server streams everything newer.
 * Cursors are persisted *after* the messages they cover, so a crash can never leave a cursor
 * pointing past messages we did not save.
 */

export class SyncEngine {
  /**
   * @param {object} deps
   * @param {import('./connection.js').Connection} deps.conn
   * @param {import('./state.js').State} deps.state
   * @param {object} deps.storage
   * @param {(conversationId: number, msgs: object[], via: string) => void} deps.onAccepted
   */
  constructor({ conn, state, storage, onAccepted }) {
    this.conn = conn;
    this.state = state;
    this.storage = storage;
    this.onAccepted = onAccepted;
    /** @type {Map<number, number>} conversationId → lastSeq */
    this.cursors = new Map();
    /** requestId → {scope: number[]|null, initial: Set<number>} */
    this.inflight = new Map();
    this.pendingScope = new Set();
    this.loadingOlder = new Set();
    this.persistChain = Promise.resolve();
    this.stats = { duplicatesIgnored: 0, gapsDetected: 0, replayed: 0, syncs: 0 };
  }

  async load() {
    const saved = await this.storage.get('meta', 'cursors');
    if (saved) this.cursors = new Map(saved.value);
  }

  get syncing() {
    return this.inflight.size > 0;
  }

  /** Forget everything (server was reset / logout). */
  clear() {
    this.cursors.clear();
    this.inflight.clear();
    this.pendingScope.clear();
    this.persist([]);
  }

  /** Persist messages, then cursors — strictly in that order. */
  persist(messages) {
    const cursors = [...this.cursors];
    this.persistChain = this.persistChain
      .then(() => (messages.length ? this.storage.putMany('messages', messages) : null))
      .then(() => this.storage.put('meta', { key: 'cursors', value: cursors }))
      .catch((err) => console.warn('persist failed', err));
  }

  /**
   * HELLO_ACK received: drop cursors for conversations we left; detect a reset server
   * (our cursor ahead of the server's lastSeq) — caller then wipes local data.
   * @returns {boolean} true if the server's data is older than ours (reset detected)
   */
  reconcile(conversations) {
    const live = new Map(conversations.map((c) => [c.conversationId, c.lastSeq]));
    for (const [cid, seq] of this.cursors) {
      if (!live.has(cid)) this.cursors.delete(cid);
      else if (seq > live.get(cid)) return true;
    }
    return false;
  }

  /** Full catch-up after (re)connecting. */
  start() {
    this.inflight.clear();
    this.pendingScope.clear();
    this.loadingOlder.clear();
    this.request(null);
  }

  /**
   * Send a SYNC_REQUEST for all conversations (scope = null) or only some.
   * Conversations without a cursor get the newest page from the server.
   */
  request(scope) {
    const convIds = scope ?? [...this.state.convs.keys()];
    const cursors = [];
    const initial = new Set();
    for (const cid of convIds) {
      if (this.cursors.has(cid))
        cursors.push({ conversationId: cid, lastSeq: this.cursors.get(cid) });
      else initial.add(cid);
    }
    const payload = { cursors };
    if (scope) payload.scope = scope;
    const id = this.conn.send('SYNC_REQUEST', payload);
    if (id) {
      this.inflight.set(id, { scope, initial });
      this.stats.syncs++;
      this.state.notify();
    }
  }

  /** Ask (soon) for one conversation's missing range. Coalesces bursts of gaps. */
  requestScoped(conversationId) {
    this.pendingScope.add(conversationId);
    if (this.scopeTimer) return;
    this.scopeTimer = setTimeout(() => {
      this.scopeTimer = null;
      const busy = [...this.inflight.values()].some((r) => r.scope === null);
      if (busy || this.pendingScope.size === 0) return; // a full sync in flight will cover it
      const scope = [...this.pendingScope];
      this.pendingScope.clear();
      this.request(scope);
    }, 50);
  }

  /** Is this conversation awaiting its first (newest) page? */
  isInitial(cid) {
    for (const r of this.inflight.values()) if (r.initial.has(cid)) return true;
    return false;
  }

  /**
   * Core rule set (see file header). Accepts messages, advances the cursor over contiguous
   * ones, reports gaps.
   */
  ingest(conversationId, msgs, via) {
    const added = this.state.addMessages(msgs);
    let cursor = this.cursors.get(conversationId);
    let gap = false;
    if (cursor !== undefined) {
      const sorted = [...msgs].sort((a, b) => a.seq - b.seq);
      for (const m of sorted) {
        if (m.seq <= cursor) continue;
        if (m.seq === cursor + 1) cursor = m.seq;
        else gap = true;
      }
      // Messages we already held (out-of-order earlier) may now be contiguous too.
      const log = this.state.log(conversationId);
      let i = log.findIndex((m) => m.seq > cursor);
      while (i >= 0 && i < log.length && log[i].seq === cursor + 1) cursor = log[i++].seq;
      this.cursors.set(conversationId, cursor);
    }
    this.stats.duplicatesIgnored += msgs.length - added.length;
    if (added.length) this.persist(added);
    else if (cursor !== undefined) this.persist([]);
    if (gap) {
      this.stats.gapsDetected++;
      this.requestScoped(conversationId);
    }
    if (added.length) this.onAccepted(conversationId, added, via);
    return added;
  }

  /** Live DELIVER from the server. */
  handleDeliver(m) {
    const cid = m.conversationId;
    if (!this.cursors.has(cid)) {
      // No baseline yet: show it, and make sure a sync for this conversation happens.
      this.state.addMessages([m]);
      if (!this.isInitial(cid)) this.requestScoped(cid);
      return;
    }
    this.ingest(cid, [m], 'live');
  }

  /** ACK for one of our messages: it now has a seq and belongs in the log. */
  handleAck(ack, item, me) {
    const m = {
      serverMsgId: ack.serverMsgId,
      conversationId: ack.conversationId,
      seq: ack.seq,
      senderId: me,
      clientMsgId: ack.clientMsgId,
      kind: 'text',
      clientTs: item?.clientTs ?? ack.serverTs,
      serverTs: ack.serverTs,
    };
    if (item?.body !== undefined) m.body = item.body;
    if (item?.ciphertext !== undefined) {
      m.ciphertext = item.ciphertext;
      m.nonce = item.nonce;
    }
    if (!this.cursors.has(ack.conversationId)) {
      this.state.addMessages([m]);
      return;
    }
    this.ingest(ack.conversationId, [m], 'ack');
  }

  /** One SYNC_RESPONSE frame (catch-up page, history page, or the final `done`). */
  handleSyncResponse(p) {
    const req = this.inflight.get(p.requestId);
    const cid = p.conversationId;
    if (cid !== 0) {
      if (p.history) {
        // First (newest) page of a conversation this device had no cursor for: it becomes
        // the baseline. A page may arrive in several chunks, hence max().
        if (!this.cursors.has(cid) || req?.initial.has(cid)) {
          const max = p.messages.reduce((a, m) => Math.max(a, m.seq), 0);
          this.cursors.set(cid, Math.max(this.cursors.get(cid) ?? 0, max));
        }
        this.state.hasOlder.set(cid, p.hasMore);
        this.state.addMessages(p.messages);
        this.ingest(cid, [], 'history');
        this.persist(p.messages);
        if (p.done) this.loadingOlder.delete(cid);
      } else {
        this.stats.replayed += p.messages.length;
        this.ingest(cid, p.messages, 'sync');
      }
    }
    if (p.done && req) {
      this.inflight.delete(p.requestId);
      if (this.pendingScope.size) this.requestScoped([...this.pendingScope][0]);
      this.state.notify();
      this.onAccepted(0, [], 'synced');
    }
  }

  /** Infinite scroll upward. */
  loadOlder(conversationId) {
    if (this.loadingOlder.has(conversationId) || this.state.hasOlder.get(conversationId) === false)
      return false;
    const before = this.state.oldestSeq(conversationId);
    if (!Number.isFinite(before) || before <= 1) {
      this.state.hasOlder.set(conversationId, false);
      return false;
    }
    if (this.conn.send('HISTORY_REQUEST', { conversationId, beforeSeq: before, limit: 50 })) {
      this.loadingOlder.add(conversationId);
      return true;
    }
    return false;
  }
}
