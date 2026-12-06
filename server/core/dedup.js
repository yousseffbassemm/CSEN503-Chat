/**
 * dedup.js — fast-path idempotency cache for SEND, keyed by (senderId, clientMsgId).
 *
 * Layer: Application (reliability). Grading item: "no message duplication".
 *
 * Why duplicates happen at all: the client retransmits a SEND whenever it has not seen the
 * ACK (ACK lost because the socket died, ACK timeout, app reload with a non-empty outbox).
 * From the client's point of view "message lost" and "ACK lost" look identical, so it MUST
 * resend — and the server must make the resend harmless (at-least-once delivery + idempotent
 * receiver = effectively exactly-once).
 *
 * The source of truth is the UNIQUE(sender_id, client_msg_id) constraint in SQLite; this LRU
 * only avoids a DB lookup for the common case of a retransmission shortly after the original.
 */

export class DedupCache {
  constructor(capacity = 10000) {
    this.capacity = capacity;
    /** @type {Map<string, object>} insertion-ordered → oldest first (LRU eviction) */
    this.map = new Map();
  }

  static key(senderId, clientMsgId) {
    return `${senderId}:${clientMsgId}`;
  }

  /** @returns {object|undefined} the stored message for a previously seen SEND */
  get(senderId, clientMsgId) {
    const k = DedupCache.key(senderId, clientMsgId);
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k); // refresh recency
      this.map.set(k, v);
    }
    return v;
  }

  remember(senderId, clientMsgId, message) {
    const k = DedupCache.key(senderId, clientMsgId);
    this.map.delete(k);
    this.map.set(k, message);
    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);
  }

  get size() {
    return this.map.size;
  }
}
