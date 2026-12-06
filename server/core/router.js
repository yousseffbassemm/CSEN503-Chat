/**
 * router.js — protocol-agnostic message handling: HELLO, SEND → ACK → DELIVER, SYNC, receipts…
 *
 * Layer: Application. The router only ever sees decoded frames {type, id, ts, payload}; it
 * cannot tell whether they arrived as JSON text over WebSocket, LMP binary over WebSocket or
 * LMP over raw TCP. That is what lets a JSON phone and an LMP phone chat with each other.
 *
 * Reliability pipeline for one chat message (grading: no loss, no duplication, instant sync):
 *   1. SEND {clientMsgId, conversationId, body|ciphertext}
 *   2. idempotency check on (sender, clientMsgId)       → duplicate? re-ACK, stop (dedup.js)
 *   3. ONE SQLite transaction: seq = ++conversation.last_seq; INSERT message   (write-ahead)
 *   4. ACK {clientMsgId → serverMsgId, seq} to the sender                       (client drops it from its outbox)
 *   5. DELIVER to every connection of every member (multi-device), except the sending one
 *   6. Offline members get it later from SYNC_REQUEST {lastSeq per conversation}
 * Every message has a gap-free per-conversation seq, so a client can always detect a gap and
 * ask for exactly what it is missing.
 */

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ErrorCode, ProtocolError } from '../../shared/protocol/errors.js';
import { MESSAGE_TYPES, PROTOCOL_VERSION } from '../../shared/protocol/schema.js';
import { utf8Length } from '../../shared/protocol/bytes.js';

/** Frame types accepted before the connection has authenticated. */
const PUBLIC_TYPES = new Set(['HELLO', 'AUTH_REGISTER', 'AUTH_LOGIN', 'PING', 'PONG', 'BYE']);

/**
 * @param {object} svc shared services
 * @param {object} svc.config
 * @param {import('../metrics/metrics.js').Metrics} svc.metrics
 * @param {import('./sessionManager.js').SessionManager} svc.sessions
 * @param {ReturnType<import('./messageStore.js').createMessageStore>} svc.store
 * @param {ReturnType<import('../features/auth.js').createAuth>} svc.auth
 * @param {import('./dedup.js').DedupCache} svc.dedup
 * @param {object} svc.log
 */
export function createRouter(svc) {
  const { config, metrics, sessions, store, auth, dedup, log } = svc;
  const frameBudget = config.maxFramePayload - 2048; // headroom for envelope/headers

  // ------------------------------------------------------------------ helpers

  /** Throw FORBIDDEN / NOT_FOUND unless the connection's user belongs to the conversation. */
  function requireMember(conn, conversationId) {
    if (store.isMember(conversationId, conn.user.id)) return;
    if (store.getConversation(conversationId)) {
      throw new ProtocolError(ErrorCode.FORBIDDEN, 'you are not a member of this conversation');
    }
    throw new ProtocolError(ErrorCode.NOT_FOUND, `conversation ${conversationId} not found`);
  }

  /**
   * Fan a stored message out to every live connection of every member (multi-device).
   * @param {object} message MESSAGE wire object
   * @param {object|null} exceptConn the sender's connection (it gets an ACK instead)
   */
  function deliver(message, exceptConn = null) {
    let n = 0;
    for (const uid of store.memberIds(message.conversationId)) {
      for (const c of sessions.connectionsOf(uid)) {
        if (c === exceptConn) continue;
        if (c.send('DELIVER', { message })) {
          c.stats.chatReceived++;
          n++;
        }
      }
    }
    metrics.inc('deliveries', n);
    return n;
  }

  /** Persist + fan out a server-generated "system" line (e.g. "alice added bob"). */
  function systemMessage(conversationId, text) {
    const { message } = store.appendMessage({
      conversationId,
      senderId: 0,
      clientMsgId: `sys-${randomUUID()}`,
      kind: 'system',
      body: text,
      clientTs: Date.now(),
    });
    metrics.chatStored();
    deliver(message);
    return message;
  }

  function usersDirectory() {
    return auth.listUsers().map((u) => {
      const entry = { userId: u.id, username: u.username, online: sessions.isOnline(u.id) };
      if (u.last_seen != null) entry.lastSeen = u.last_seen;
      return entry;
    });
  }

  /** Split messages into frames that respect the max frame size (sync/history pages). */
  function chunkMessages(msgs) {
    const chunks = [];
    let cur = [];
    let size = 0;
    for (const m of msgs) {
      const s = utf8Length(JSON.stringify(m)) + 8;
      if (cur.length > 0 && size + s > frameBudget) {
        chunks.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(m);
      size += s;
    }
    if (cur.length > 0 || chunks.length === 0) chunks.push(cur);
    return chunks;
  }

  /** Send one logical page as ≥ 1 SYNC_RESPONSE frames. */
  function sendPage(conn, conversationId, msgs, { hasMore, history, done = false, requestId }) {
    const chunks = chunkMessages(msgs);
    chunks.forEach((chunk, i) => {
      const last = i === chunks.length - 1;
      conn.send('SYNC_RESPONSE', {
        conversationId,
        messages: chunk,
        hasMore: last ? hasMore : !history || hasMore,
        history,
        done: last && done,
        requestId,
      });
    });
  }

  // ------------------------------------------------------------------ handlers

  const handlers = {
    /** Authenticate a (re)connecting device with its session token. */
    HELLO(conn, { payload }) {
      if (conn.user) throw new ProtocolError(ErrorCode.CONFLICT, 'already authenticated');
      if (payload.protocolVersion !== PROTOCOL_VERSION) {
        throw new ProtocolError(
          ErrorCode.UNSUPPORTED_VERSION,
          `server speaks v${PROTOCOL_VERSION}`,
        );
      }
      const res = auth.validateToken(payload.token, payload.deviceId);
      if (!res) {
        metrics.inc('authFailures');
        throw new ProtocolError(ErrorCode.AUTH_FAILED, 'invalid or expired session token');
      }
      conn.deviceId = payload.deviceId;
      conn.clientName = payload.clientName ?? null;
      conn.tokenHash = res.tokenHash;
      const cameOnline = sessions.bindUser(conn, res.user);
      const reconnect = metrics.noteDevice(payload.deviceId);
      conn.send('HELLO_ACK', {
        userId: res.user.id,
        username: res.user.username,
        serverTime: Date.now(),
        heartbeatMs: config.heartbeatIntervalMs,
        connectionId: conn.id,
        protocol: conn.protocolKey,
        conversations: store.listConversationViews(res.user.id),
        users: usersDirectory(),
      });
      conn.send('PING', { t0: Date.now() }); // immediate RTT sample (heartbeat starts 15 s later)
      if (cameOnline) {
        sessions.broadcast(
          'PRESENCE',
          { userId: res.user.id, username: res.user.username, online: true },
          { except: conn },
        );
      }
      log.info(
        `[conn ${conn.id}] ${res.user.username} ${reconnect ? 're' : ''}connected via ${conn.protocol.name}/${conn.transport} from ${conn.remoteAddress}`,
      );
    },

    /** Reliable, idempotent message submission (see file header). */
    SEND(conn, frame) {
      const p = frame.payload;
      const uid = conn.user.id;
      requireMember(conn, p.conversationId);
      if ((p.attempt ?? 1) > 1) metrics.inc('retransmitsReceived');

      let message = dedup.get(uid, p.clientMsgId);
      let duplicate = message !== undefined;
      if (!duplicate) {
        ({ message, duplicate } = store.appendMessage({
          conversationId: p.conversationId,
          senderId: uid,
          clientMsgId: p.clientMsgId,
          body: p.body,
          ciphertext: p.ciphertext,
          nonce: p.nonce,
          clientTs: p.clientTs,
        }));
        dedup.remember(uid, p.clientMsgId, message);
      }
      // ACK only after the commit above: an ACKed message can never be lost.
      conn.send('ACK', {
        clientMsgId: p.clientMsgId,
        serverMsgId: message.serverMsgId,
        conversationId: message.conversationId,
        seq: message.seq,
        serverTs: message.serverTs,
        duplicate,
      });
      if (duplicate) {
        metrics.inc('duplicatesRejected'); // stored once, delivered once — just re-ACKed
      } else {
        metrics.chatStored();
        conn.stats.chatSent++;
        deliver(message, conn);
      }
      metrics.observe('processingMs', performance.now() - frame.receivedHr);
    },

    /** Cumulative "my devices have everything up to seq N" (drives the ✓✓ ticks). */
    DELIVERY_RECEIPT(conn, { payload: p }) {
      requireMember(conn, p.conversationId);
      if (p.e2eMs !== undefined && p.e2eMs < 600000) metrics.observe('e2eMs', p.e2eMs);
      const seq = store.markDelivered(p.conversationId, conn.user.id, p.upToSeq);
      if (seq === false) return; // did not advance → nothing to tell anyone
      const others = store.memberIds(p.conversationId).filter((u) => u !== conn.user.id);
      sessions.sendToUsers(others, 'DELIVERY_RECEIPT', {
        conversationId: p.conversationId,
        upToSeq: seq,
        userId: conn.user.id,
      });
    },

    /** Cumulative read marker; also sent to the reader's other devices (unread badges sync). */
    READ_RECEIPT(conn, { payload: p }) {
      requireMember(conn, p.conversationId);
      const seq = store.markRead(p.conversationId, conn.user.id, p.upToSeq);
      if (seq === false) return;
      sessions.sendToUsers(
        store.memberIds(p.conversationId),
        'READ_RECEIPT',
        { conversationId: p.conversationId, upToSeq: seq, userId: conn.user.id },
        { except: conn },
      );
    },

    /**
     * Offline catch-up. For each conversation:
     *  - client sent a cursor (lastSeq) → stream EVERY message with seq > lastSeq, in order,
     *    in pages (history = false);
     *  - no cursor (new device / new conversation) → newest page only (history = true); older
     *    pages come on demand via HISTORY_REQUEST (infinite scroll upward).
     * The whole response is written in one synchronous pass, so no live DELIVER can interleave
     * with it on this socket — ordering on the wire is: sync pages, then later messages.
     */
    SYNC_REQUEST(conn, { id: requestId, payload: p }) {
      metrics.inc('syncRequests');
      const pageSize = Math.min(Math.max(p.pageSize ?? config.syncPageSize, 1), 500);
      const cursors = new Map(p.cursors.map((c) => [c.conversationId, c.lastSeq]));
      let convIds = store.conversationIdsOf(conn.user.id);
      if (p.scope) {
        const wanted = new Set(p.scope);
        convIds = convIds.filter((c) => wanted.has(c));
      }
      let replayed = 0;
      for (const cid of convIds) {
        if (cursors.has(cid)) {
          let after = cursors.get(cid);
          for (;;) {
            const batch = store.messagesAfter(cid, after, pageSize + 1);
            if (batch.length === 0) break;
            const more = batch.length > pageSize;
            if (more) batch.pop();
            sendPage(conn, cid, batch, { hasMore: more, history: false, requestId });
            replayed += batch.length;
            after = batch[batch.length - 1].seq;
            if (!more) break;
          }
        } else {
          const latest = store.latestMessages(cid, config.initialHistoryPage);
          sendPage(conn, cid, latest, {
            hasMore: latest.length > 0 && latest[0].seq > 1,
            history: true,
            requestId,
          });
          replayed += latest.length;
        }
      }
      metrics.inc('syncMessagesReplayed', replayed);
      conn.send('SYNC_RESPONSE', {
        conversationId: 0,
        messages: [],
        hasMore: false,
        history: false,
        done: true,
        requestId,
      });
    },

    /** Older messages for infinite scroll upward. */
    HISTORY_REQUEST(conn, { id: requestId, payload: p }) {
      requireMember(conn, p.conversationId);
      metrics.inc('historyRequests');
      const limit = Math.min(Math.max(p.limit ?? 50, 1), 200);
      const msgs = store.messagesBefore(p.conversationId, p.beforeSeq, limit);
      sendPage(conn, p.conversationId, msgs, {
        hasMore: msgs.length > 0 && msgs[0].seq > 1,
        history: true,
        done: true,
        requestId,
      });
    },

    /** Ephemeral: relayed, never stored, dropped first under backpressure. */
    TYPING(conn, { payload: p }) {
      requireMember(conn, p.conversationId);
      const others = store.memberIds(p.conversationId).filter((u) => u !== conn.user.id);
      sessions.sendToUsers(
        others,
        'TYPING',
        { conversationId: p.conversationId, typing: p.typing, userId: conn.user.id },
        { ephemeral: true },
      );
    },

    /** Client measures RTT / clock offset (NTP-style: t0 client send, t1 server recv, t2 server send). */
    PING(conn, frame) {
      conn.send('PONG', { t0: frame.payload.t0, t1: frame.receivedAt, t2: Date.now() });
    },

    /** Reply to the server's heartbeat PING → per-client RTT on the server clock. */
    PONG(conn, { payload }) {
      const rtt = Date.now() - payload.t0;
      if (rtt >= 0 && rtt < 120000) {
        conn.rttMs = rtt;
        metrics.observe('rttMs', rtt);
      }
    },

    /** Polite disconnect. reason "logout" also revokes the session token. */
    BYE(conn, { payload }) {
      if (payload.reason === 'logout' && conn.tokenHash) auth.revokeTokenHash(conn.tokenHash);
      conn.close('client said BYE');
    },
  };

  /** Install handlers contributed by feature modules (auth, groups). */
  function use(extra) {
    Object.assign(handlers, extra);
  }

  /**
   * Dispatch one decoded frame. Errors thrown here become ERROR frames for this connection
   * only (see Connection.receive).
   */
  async function handle(conn, frame) {
    const def = MESSAGE_TYPES[frame.type];
    if (def.dir === 's2c') {
      throw new ProtocolError(
        ErrorCode.WRONG_DIRECTION,
        `${frame.type} is a server-to-client message`,
      );
    }
    if (!conn.user && !PUBLIC_TYPES.has(frame.type)) {
      throw new ProtocolError(ErrorCode.NOT_AUTHENTICATED, `${frame.type} requires HELLO first`);
    }
    const h = handlers[frame.type];
    if (!h) throw new ProtocolError(ErrorCode.UNKNOWN_TYPE, `no handler for ${frame.type}`);
    await h(conn, frame);
  }

  /** Cleanup when a socket closes (gracefully or not): presence, last-seen, logging. */
  function onConnectionClosed(conn, reason) {
    const { userId, wentOffline } = sessions.remove(conn);
    if (userId !== null && wentOffline) {
      const ts = Date.now();
      auth.touchLastSeen(userId, ts);
      sessions.broadcast('PRESENCE', {
        userId,
        username: conn.user.username,
        online: false,
        lastSeen: ts,
      });
    }
    log.info(
      `[conn ${conn.id}] closed (${conn.user?.username ?? 'anonymous'}, ${conn.protocolKey}): ${reason}`,
    );
  }

  return { handle, use, deliver, systemMessage, requireMember, onConnectionClosed, handlers };
}
