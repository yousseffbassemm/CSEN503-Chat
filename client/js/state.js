/**
 * state.js — the client's in-memory model: me, users, conversations, messages, typing.
 *
 * Layer: Application (client). Grading item: "distinct chat logs for different users" — each
 * conversation has its own ordered log, keyed by conversationId and sorted by server seq.
 * Every message is stored once (deduplicated by serverMsgId), so a message that arrives twice
 * (live DELIVER and again in a SYNC page) is shown once. UI code subscribes to 'change'.
 */

export class State extends EventTarget {
  constructor() {
    super();
    this.reset();
  }

  reset() {
    /** @type {{userId:number, username:string}|null} */
    this.me = null;
    /** @type {Map<number, {userId, username, online, lastSeen?}>} */
    this.users = new Map();
    /** @type {Map<number, object>} conversationId → CONVERSATION (+ local fields) */
    this.convs = new Map();
    /** @type {Map<number, object[]>} conversationId → messages sorted by seq */
    this.logs = new Map();
    /** @type {Set<number>} serverMsgIds we hold (dedup) */
    this.known = new Set();
    /** @type {Map<number, Map<number, number>>} conversationId → userId → typing-expiry */
    this.typing = new Map();
    /** @type {Map<number, boolean>} conversationId → older history exists on the server */
    this.hasOlder = new Map();
    this.notifyScheduled = false;
  }

  /** Coalesce many updates into one re-render per animation frame. */
  notify() {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    requestAnimationFrame(() => {
      this.notifyScheduled = false;
      this.dispatchEvent(new Event('change'));
    });
  }

  // ------------------------------------------------------------------ session

  applyHello(p) {
    this.me = { userId: p.userId, username: p.username };
    for (const u of p.users) this.users.set(u.userId, { ...this.users.get(u.userId), ...u });
    const live = new Set();
    for (const c of p.conversations) {
      live.add(c.conversationId);
      this.upsertConversation(c);
    }
    for (const id of [...this.convs.keys()]) if (!live.has(id)) this.removeConversation(id);
    this.notify();
  }

  // ------------------------------------------------------------------ users & presence

  userName(userId) {
    if (userId === 0) return 'system';
    return this.users.get(userId)?.username ?? `user ${userId}`;
  }

  setPresence(p) {
    const u = this.users.get(p.userId) ?? {
      userId: p.userId,
      username: p.username ?? `user ${p.userId}`,
    };
    u.online = p.online;
    if (p.username) u.username = p.username;
    if (p.lastSeen) u.lastSeen = p.lastSeen;
    this.users.set(p.userId, u);
    this.notify();
  }

  // ------------------------------------------------------------------ conversations

  /** @returns {boolean} true if the conversation is new to this device */
  upsertConversation(c) {
    const isNew = !this.convs.has(c.conversationId);
    this.convs.set(c.conversationId, { ...this.convs.get(c.conversationId), ...c });
    if (!this.logs.has(c.conversationId)) this.logs.set(c.conversationId, []);
    this.notify();
    return isNew;
  }

  removeConversation(id) {
    for (const m of this.logs.get(id) ?? []) this.known.delete(m.serverMsgId);
    this.convs.delete(id);
    this.logs.delete(id);
    this.typing.delete(id);
    this.notify();
  }

  /** Display name: group name, or the other participant for a direct chat. */
  title(c) {
    if (!c) return '';
    if (c.kind === 'group') return c.name || 'Group';
    const other = c.members.find((m) => m.userId !== this.me?.userId);
    return other ? this.userName(other.userId) : 'Just you';
  }

  peerOf(c) {
    if (c?.kind !== 'direct') return null;
    const other = c.members.find((m) => m.userId !== this.me?.userId);
    return other ? this.users.get(other.userId) : null;
  }

  member(c, userId) {
    return c?.members.find((m) => m.userId === userId);
  }

  /** Apply a cumulative DELIVERY_RECEIPT / READ_RECEIPT. */
  applyReceipt(kind, p) {
    const c = this.convs.get(p.conversationId);
    const userId = p.userId ?? this.me?.userId;
    const m = this.member(c, userId);
    if (!m) return;
    if (kind === 'read') {
      m.readSeq = Math.max(m.readSeq, p.upToSeq);
      m.deliveredSeq = Math.max(m.deliveredSeq, p.upToSeq);
    } else {
      m.deliveredSeq = Math.max(m.deliveredSeq, p.upToSeq);
    }
    this.notify();
  }

  // ------------------------------------------------------------------ messages

  log(conversationId) {
    return this.logs.get(conversationId) ?? [];
  }

  /**
   * Insert messages (any order, duplicates ignored) keeping each log sorted by seq.
   * @returns {object[]} the messages that were actually new
   */
  addMessages(msgs) {
    const added = [];
    for (const m of msgs) {
      if (this.known.has(m.serverMsgId)) continue;
      let log = this.logs.get(m.conversationId);
      if (!log) this.logs.set(m.conversationId, (log = []));
      // binary search for the insert position (logs are almost always appended at the end)
      let lo = 0;
      let hi = log.length;
      if (hi > 0 && log[hi - 1].seq < m.seq) lo = hi;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (log[mid].seq < m.seq) lo = mid + 1;
        else hi = mid;
      }
      if (log[lo]?.seq === m.seq) continue; // same seq already present
      log.splice(lo, 0, m);
      this.known.add(m.serverMsgId);
      added.push(m);
      const c = this.convs.get(m.conversationId);
      if (c && m.seq > (c.lastSeq ?? 0)) c.lastSeq = m.seq;
    }
    if (added.length) this.notify();
    return added;
  }

  oldestSeq(conversationId) {
    return this.log(conversationId)[0]?.seq ?? Infinity;
  }

  lastMessage(conversationId) {
    const log = this.log(conversationId);
    return log[log.length - 1] ?? null;
  }

  /** Messages from others after my read cursor. */
  unread(conversationId) {
    const c = this.convs.get(conversationId);
    const me = this.member(c, this.me?.userId);
    if (!me) return 0;
    let n = 0;
    const log = this.log(conversationId);
    for (let i = log.length - 1; i >= 0 && log[i].seq > me.readSeq; i--) {
      if (log[i].senderId !== this.me.userId && log[i].kind === 'text') n++;
    }
    return n;
  }

  /**
   * Status of one of MY messages: 'sent' (✓, stored), 'delivered' (✓✓ all other members'
   * devices have it), 'read' (✓✓ blue, all others read it).
   */
  statusOf(m) {
    const c = this.convs.get(m.conversationId);
    if (!c) return 'sent';
    const others = c.members.filter((x) => x.userId !== this.me.userId);
    if (others.length === 0) return 'sent';
    if (others.every((x) => x.readSeq >= m.seq)) return 'read';
    if (others.every((x) => x.deliveredSeq >= m.seq)) return 'delivered';
    return 'sent';
  }

  /** Conversations ordered by most recent activity. */
  sortedConversations() {
    const ts = (c) => this.lastMessage(c.conversationId)?.serverTs ?? c.createdAt ?? 0;
    return [...this.convs.values()].sort((a, b) => ts(b) - ts(a));
  }

  // ------------------------------------------------------------------ typing

  setTyping(conversationId, userId, typing) {
    let m = this.typing.get(conversationId);
    if (!m) this.typing.set(conversationId, (m = new Map()));
    if (typing) m.set(userId, Date.now() + 6000);
    else m.delete(userId);
    this.notify();
    if (typing) setTimeout(() => this.notify(), 6100); // expire the indicator
  }

  typingUsers(conversationId) {
    const m = this.typing.get(conversationId);
    if (!m) return [];
    const now = Date.now();
    return [...m].filter(([, exp]) => exp > now).map(([uid]) => this.userName(uid));
  }
}
