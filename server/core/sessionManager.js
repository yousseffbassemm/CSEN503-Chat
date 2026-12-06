/**
 * sessionManager.js — registry of live connections, which user each belongs to, and presence.
 *
 * Layer: Transport/Application boundary. Grading items: "support for simultaneous multiple
 * client connections", "bi-directional exchange between all connected clients", and the
 * multi-device rule (one user may be connected from several devices; each gets every message).
 *
 * The router never touches sockets directly; it asks this manager "send X to user U" and the
 * manager fans out to every connection of U, whatever protocol/transport each one uses.
 */

export class SessionManager {
  /** @param {import('../metrics/metrics.js').Metrics} metrics */
  constructor(metrics) {
    this.metrics = metrics;
    /** @type {Map<number, import('../transport/connection.js').Connection>} */
    this.conns = new Map();
    /** @type {Map<number, Set<import('../transport/connection.js').Connection>>} userId → conns */
    this.byUser = new Map();
    this.nextId = 1;
  }

  get size() {
    return this.conns.size;
  }

  /** Track a newly accepted connection (not yet authenticated). */
  add(conn) {
    conn.id = this.nextId++;
    this.conns.set(conn.id, conn);
    this.metrics.inc('connectionsOpened');
    this.metrics.notePeak(this.conns.size);
  }

  /**
   * Attach an authenticated user to a connection.
   * @returns {boolean} true if this is the user's first live connection (they just came online)
   */
  bindUser(conn, user) {
    conn.user = user;
    let set = this.byUser.get(user.id);
    const cameOnline = !set || set.size === 0;
    if (!set) this.byUser.set(user.id, (set = new Set()));
    set.add(conn);
    return cameOnline;
  }

  /**
   * Forget a closed connection.
   * @returns {{userId: number|null, wentOffline: boolean}}
   */
  remove(conn) {
    if (!this.conns.delete(conn.id)) return { userId: null, wentOffline: false };
    this.metrics.inc('connectionsClosed');
    if (!conn.user) return { userId: null, wentOffline: false };
    const set = this.byUser.get(conn.user.id);
    set?.delete(conn);
    const wentOffline = !set || set.size === 0;
    if (wentOffline) this.byUser.delete(conn.user.id);
    return { userId: conn.user.id, wentOffline };
  }

  isOnline(userId) {
    return (this.byUser.get(userId)?.size ?? 0) > 0;
  }

  connectionsOf(userId) {
    return this.byUser.get(userId) ?? new Set();
  }

  /**
   * Send a frame to every connection of every listed user.
   * @param {Iterable<number>} userIds
   * @param {string} type
   * @param {object} payload
   * @param {{except?: object, ephemeral?: boolean}} [opts] except = skip this connection
   * @returns {number} frames written
   */
  sendToUsers(userIds, type, payload, opts = {}) {
    let n = 0;
    for (const uid of userIds) {
      for (const c of this.connectionsOf(uid)) {
        if (c === opts.except) continue;
        if (c.send(type, payload, opts)) n++;
      }
    }
    return n;
  }

  /** Send to every authenticated connection (presence, directory updates). */
  broadcast(type, payload, opts = {}) {
    let n = 0;
    for (const c of this.conns.values()) {
      if (!c.user || c === opts.except) continue;
      if (c.send(type, payload, opts)) n++;
    }
    return n;
  }

  authenticatedCount() {
    let n = 0;
    for (const c of this.conns.values()) if (c.user) n++;
    return n;
  }

  onlineUserCount() {
    return this.byUser.size;
  }

  /** Histogram of connections by a connection property (e.g. protocolKey, transport). */
  countBy(prop) {
    const out = {};
    for (const c of this.conns.values()) out[c[prop]] = (out[c[prop]] || 0) + 1;
    return out;
  }

  /** Rows for the dashboard's connected-clients table. */
  describe(now = Date.now()) {
    return [...this.conns.values()].map((c) => c.describe(now));
  }

  all() {
    return [...this.conns.values()];
  }
}
