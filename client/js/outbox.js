/**
 * outbox.js — persistent outgoing queue: a message stays here until the server ACKs it.
 *
 * Layer: Application (client reliability). Grading item: "no message loss".
 *  1. The user hits Send → the message gets a UUID clientMsgId and is written to IndexedDB
 *     BEFORE anything goes on the wire (status ⏳). Closing the tab now loses nothing.
 *  2. It is sent whenever the session is ready; on every reconnect ALL pending items are
 *     re-sent in creation order.
 *  3. If no ACK arrives in time it is re-sent with exponential backoff (2 s, 4 s, … ≤ 30 s),
 *     with `attempt` incremented so the server can count retransmissions.
 *  4. ACK {clientMsgId} → removed from the outbox (status ✓).
 * Re-sending is always safe: the server deduplicates on (sender, clientMsgId).
 */

const ACK_TIMEOUT_BASE_MS = 2000;
const ACK_TIMEOUT_MAX_MS = 30000;

export class Outbox {
  /**
   * @param {object} storage storage.js store
   * @param {(item: object) => number} transmit sends a SEND frame, returns frame id (0 = not sent)
   * @param {() => void} onChange UI refresh callback
   */
  constructor(storage, transmit, onChange) {
    this.storage = storage;
    this.transmit = transmit;
    this.onChange = onChange;
    /** @type {Map<string, object>} clientMsgId → item */
    this.items = new Map();
    this.timer = setInterval(() => this.retransmitExpired(), 1000);
  }

  async load() {
    for (const it of await this.storage.getAll('outbox')) this.items.set(it.clientMsgId, it);
  }

  get size() {
    return this.items.size;
  }

  /** Items of a conversation in creation order (rendered as pending bubbles). */
  forConversation(conversationId) {
    return [...this.items.values()]
      .filter((i) => i.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Queue a new message: persist first, then try to send.
   * @param {object} item {clientMsgId, conversationId, body|{ciphertext, nonce}, clientTs, text}
   */
  async add(item) {
    const full = { ...item, attempt: 0, createdAt: Date.now(), lastSentAt: 0, failed: false };
    this.items.set(full.clientMsgId, full);
    await this.storage.put('outbox', full);
    this.send(full);
    this.onChange();
  }

  send(item) {
    if (item.failed) return;
    item.attempt++;
    const frameId = this.transmit(item);
    if (frameId) {
      item.frameId = frameId;
      item.lastSentAt = Date.now();
    } else {
      item.attempt--; // not connected: does not count as an attempt
    }
  }

  /** Session (re)established: send everything still pending, oldest first. */
  flush() {
    const pending = [...this.items.values()]
      .filter((i) => !i.failed)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const it of pending) this.send(it);
  }

  retransmitExpired() {
    const now = Date.now();
    for (const it of this.items.values()) {
      if (it.failed || it.lastSentAt === 0) continue;
      const timeout = Math.min(ACK_TIMEOUT_MAX_MS, ACK_TIMEOUT_BASE_MS * 2 ** (it.attempt - 1));
      if (now - it.lastSentAt > timeout) this.send(it);
    }
  }

  /** ACK (or our own message seen via DELIVER/SYNC from another path) → done. */
  async confirm(clientMsgId) {
    const it = this.items.get(clientMsgId);
    if (!it) return null;
    this.items.delete(clientMsgId);
    await this.storage.delete('outbox', clientMsgId);
    this.onChange();
    return it;
  }

  /** The server rejected this SEND (e.g. FORBIDDEN): stop retrying, let the user decide. */
  failByFrameId(frameId, reason) {
    for (const it of this.items.values()) {
      if (it.frameId === frameId) {
        it.failed = true;
        it.error = reason;
        this.storage.put('outbox', it);
        this.onChange();
        return it;
      }
    }
    return null;
  }

  retry(clientMsgId) {
    const it = this.items.get(clientMsgId);
    if (!it) return;
    it.failed = false;
    it.error = undefined;
    this.storage.put('outbox', it);
    this.send(it);
    this.onChange();
  }

  async discard(clientMsgId) {
    await this.confirm(clientMsgId);
  }

  dispose() {
    clearInterval(this.timer);
  }
}
