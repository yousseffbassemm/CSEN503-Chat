/**
 * main.js — boots the web client and connects the pieces:
 *
 *   Connection (socket, reconnect, heartbeat)  ──frames──▶  handlers below
 *   handlers ──▶ State (model) ──'change'──▶ UI (rendering)
 *   UI ──actions──▶ Outbox (persistent SEND queue) / SyncEngine (seq cursors) / Connection
 *
 * Layer: Application (client). Session flow:
 *   no token  → login screen → AUTH_LOGIN/AUTH_REGISTER → AUTH_RESULT(token) → HELLO
 *   token     → HELLO immediately on every (re)connect (silent auto-login)
 *   HELLO_ACK → state from server → SYNC_REQUEST (catch-up) → outbox.flush() (resend queued)
 */

import { State } from './state.js';
import { Connection } from './connection.js';
import { Outbox } from './outbox.js';
import { SyncEngine } from './sync.js';
import { openStorage, deleteStorage } from './storage.js';
import * as E2E from './crypto.js';
import { createUI } from './ui.js';
import { createDiagnostics } from './diagnostics.js';
import { PROTOCOL_VERSION } from '../../shared/protocol/schema.js';
import { ErrorCode } from '../../shared/protocol/errors.js';
import { utf8Length } from '../../shared/protocol/bytes.js';

// ------------------------------------------------------------------ small helpers

/** localStorage wrapper that never throws (private mode, quota…). */
const LS = {
  get(k, d = null) {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};

/** UUID v4 from crypto.getRandomValues (crypto.randomUUID needs a secure context). */
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function clientName() {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : 'web';
  const br = /CriOS|Chrome/.test(ua)
    ? 'Chrome'
    : /Firefox|FxiOS/.test(ua)
      ? 'Firefox'
      : /Safari/.test(ua)
        ? 'Safari'
        : 'browser';
  return `${br} on ${os}`;
}

// ------------------------------------------------------------------ singletons

const deviceId = LS.get('deviceId') ?? uuid();
LS.set('deviceId', deviceId);

const state = new State();
const conn = new Connection({
  url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
  protocol: LS.get('protocol', 'json'),
});

let session = { token: LS.get('token'), me: LS.get('me') };
let storage = null;
let outbox = null;
let sync = null;
let helloFrameId = 0;
let pendingAuth = null; // {resolve, reject, frameId}
const pendingOpen = new Set(); // frame ids of DIRECT_OPEN / GROUP_CREATE we want to open on reply
let openCid = null;

/** Derived E2E keys: conversationId → Uint8Array. Persisted per user+salt in localStorage. */
const keys = new Map();
const decryptCache = new Map(); // serverMsgId → {key, text}

// ------------------------------------------------------------------ per-user data

async function initUserData(user) {
  if (storage?.userId === user.userId) return;
  outbox?.dispose();
  storage?.close();
  state.reset();
  keys.clear();
  decryptCache.clear();
  state.me = user;
  storage = await openStorage(user.userId);
  storage.userId = user.userId;
  outbox = new Outbox(storage, transmit, () => state.notify());
  await outbox.load();
  sync = new SyncEngine({ conn, state, storage, onAccepted });
  await sync.load();
  // Render instantly from the local cache (works offline), the server refines it after HELLO.
  const cache = await storage.get('meta', 'snapshot');
  if (cache) {
    for (const u of cache.value.users) state.users.set(u.userId, u);
    for (const c of cache.value.convs) state.upsertConversation(c);
  }
  state.addMessages(await storage.getAll('messages'));
  for (const c of state.convs.values()) loadKey(c);
}

function saveSnapshot() {
  if (!storage) return;
  clearTimeout(saveSnapshot.t);
  saveSnapshot.t = setTimeout(() => {
    storage.put('meta', {
      key: 'snapshot',
      value: { users: [...state.users.values()], convs: [...state.convs.values()] },
    });
  }, 300);
}

async function wipeLocalData(userId) {
  outbox?.dispose();
  storage?.close();
  storage = null;
  outbox = null;
  sync = null;
  deleteStorage(userId);
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(`key:${userId}:`)) LS.del(k);
  } catch {}
}

// ------------------------------------------------------------------ outgoing

/** Outbox → wire. Returns the frame id (0 = not sent now; it stays queued). */
function transmit(item) {
  if (!conn.ready) return 0;
  const payload = {
    clientMsgId: item.clientMsgId,
    conversationId: item.conversationId,
    clientTs: item.clientTs,
    attempt: Math.min(item.attempt, 255),
  };
  if (item.ciphertext) {
    payload.ciphertext = item.ciphertext;
    payload.nonce = item.nonce;
  } else payload.body = item.body;
  return conn.send('SEND', payload);
}

function sendHello() {
  helloFrameId = conn.send('HELLO', {
    token: session.token,
    deviceId,
    protocolVersion: PROTOCOL_VERSION,
    clientName: clientName(),
  });
}

// ------------------------------------------------------------------ receipts

const receiptTimers = new Map();
const lastE2E = new Map(); // conversationId → latest live e2e sample

/** New messages accepted (live, sync or history): confirm delivery, maybe mark read. */
function onAccepted(cid, added, via) {
  if (cid === 0) return; // end of a sync round
  const me = state.me?.userId;
  for (const m of added) {
    // Our own message arrived via sync/deliver (e.g. ACK was lost): it is stored → done.
    if (m.senderId === me && outbox?.items.has(m.clientMsgId)) outbox.confirm(m.clientMsgId);
    if (via === 'live' && m.senderId !== me)
      lastE2E.set(cid, Math.max(0, Math.round(conn.serverNow() - m.clientTs)));
  }
  if (!added.some((m) => m.senderId !== me)) return;
  clearTimeout(receiptTimers.get(cid));
  receiptTimers.set(
    cid,
    setTimeout(() => {
      sendDeliveryReceipt(cid);
      if (cid === openCid && document.visibilityState === 'visible' && ui.isAtBottom) markRead(cid);
    }, 250),
  );
}

function sendDeliveryReceipt(cid) {
  const seq = sync?.cursors.get(cid);
  const meMember = state.member(state.convs.get(cid), state.me?.userId);
  if (!seq || !conn.ready || (meMember && meMember.deliveredSeq >= seq)) return;
  const p = { conversationId: cid, upToSeq: seq };
  if (lastE2E.has(cid)) {
    p.e2eMs = Math.min(lastE2E.get(cid), 0xffffffff);
    lastE2E.delete(cid);
  }
  if (conn.send('DELIVERY_RECEIPT', p) && meMember) meMember.deliveredSeq = seq;
}

function markRead(cid) {
  const seq = sync?.cursors.get(cid);
  const c = state.convs.get(cid);
  const meMember = state.member(c, state.me?.userId);
  if (!seq || !meMember || meMember.readSeq >= seq || !conn.ready) return;
  if (conn.send('READ_RECEIPT', { conversationId: cid, upToSeq: seq })) {
    meMember.readSeq = seq;
    meMember.deliveredSeq = Math.max(meMember.deliveredSeq, seq);
    state.notify();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && openCid !== null) markRead(openCid);
});

// ------------------------------------------------------------------ encryption keys

const keyName = (c) => `key:${state.me.userId}:${c.conversationId}:${c.salt}`;

function loadKey(c) {
  const b64 = LS.get(keyName(c));
  if (b64) keys.set(c.conversationId, E2E.keyFromBase64(b64));
}

function textOf(m) {
  if (m.body !== undefined) return { text: m.body };
  if (!m.ciphertext) return { text: '' };
  const key = keys.get(m.conversationId);
  if (!key) return { text: '🔒 Encrypted message — enter the passphrase to read it', locked: true };
  const cached = decryptCache.get(m.serverMsgId);
  if (cached?.key === key) return cached.out;
  const plain = E2E.decryptText(m.ciphertext, m.nonce, key);
  const out =
    plain === null
      ? { text: '🔒 Cannot decrypt — different passphrase?', locked: true }
      : { text: plain };
  decryptCache.set(m.serverMsgId, { key, out });
  return out;
}

// ------------------------------------------------------------------ incoming frames

const handlers = {
  async AUTH_RESULT(p) {
    const pa = pendingAuth;
    pendingAuth = null;
    if (!p.ok) {
      pa?.reject(new Error(p.error || 'authentication failed'));
      return;
    }
    session = { token: p.token, me: { userId: p.userId, username: p.username } };
    LS.set('token', session.token);
    LS.set('me', session.me);
    await initUserData(session.me);
    sendHello();
    pa?.resolve();
  },

  async HELLO_ACK(p) {
    conn.ready = true;
    conn.setStatus('ready');
    if (sync.reconcile(p.conversations)) {
      // The server's history is *behind* ours → its database was reset. Start clean.
      const me = { userId: p.userId, username: p.username };
      await wipeLocalData(me.userId);
      await initUserData(me);
      ui.toast('Server data was reset — local cache cleared');
    }
    session.me = { userId: p.userId, username: p.username };
    LS.set('me', session.me);
    state.applyHello(p);
    for (const c of p.conversations) loadKey(c);
    saveSnapshot();
    ui.showMain();
    sync.start(); // catch up on everything missed while offline
    outbox.flush(); // then re-send whatever is still queued
    // Three quick PINGs: RTT + NTP clock offset right away (not 15 s later), so latency
    // samples and the clientTs of the first messages are already offset-corrected.
    (async () => {
      for (let i = 0; i < 3 && conn.ready; i++) await conn.ping(3000).catch(() => {});
    })();
  },

  ACK(p) {
    const item = outbox.items.get(p.clientMsgId);
    sync.handleAck(p, item, state.me.userId);
    outbox.confirm(p.clientMsgId);
  },

  DELIVER(p) {
    sync.handleDeliver(p.message);
  },

  SYNC_RESPONSE(p) {
    sync.handleSyncResponse(p);
  },

  DELIVERY_RECEIPT(p) {
    state.applyReceipt('delivered', p);
  },

  READ_RECEIPT(p) {
    state.applyReceipt('read', p);
  },

  TYPING(p) {
    state.setTyping(p.conversationId, p.userId, p.typing);
  },

  PRESENCE(p) {
    state.setPresence(p);
    saveSnapshot();
  },

  CONV_UPDATE(p) {
    const c = p.conversation;
    if (p.removed) {
      state.removeConversation(c.conversationId);
      sync.cursors.delete(c.conversationId);
      if (ui.openCid === c.conversationId) ui.closeConversation();
      ui.toast(`You are no longer in “${state.title(c)}”`);
      saveSnapshot();
      return;
    }
    const isNew = state.upsertConversation(c);
    loadKey(c);
    if (isNew && !sync.cursors.has(c.conversationId)) sync.requestScoped(c.conversationId);
    if (p.requestId !== undefined && pendingOpen.delete(p.requestId))
      ui.openConversation(c.conversationId);
    saveSnapshot();
  },

  ERROR(p) {
    if (p.code === ErrorCode.AUTH_FAILED && p.refId === helloFrameId) {
      // Token no longer valid (expired, logged out elsewhere, server DB reset).
      const uid = session.me?.userId;
      session = { token: null, me: null };
      LS.del('token');
      LS.del('me');
      if (uid) wipeLocalData(uid);
      state.reset();
      ui.showLogin('Your session expired — please log in again.');
      return;
    }
    if (pendingAuth && p.refId === pendingAuth.frameId) {
      pendingAuth.reject(new Error(p.message));
      pendingAuth = null;
      return;
    }
    if (outbox?.failByFrameId(p.refId, p.message)) return;
    ui.toast(`${p.name}: ${p.message}`);
  },

  BYE(p) {
    if (p.reason) console.info('server BYE:', p.reason);
  },
};

conn.addEventListener('frame', async (ev) => {
  const f = ev.detail;
  try {
    await handlers[f.type]?.(f.payload, f);
  } catch (err) {
    console.error(`handler ${f.type} failed`, err);
  }
});

conn.addEventListener('open', () => {
  if (session.token) sendHello();
});

conn.addEventListener('close', () => state.notify());

// ------------------------------------------------------------------ actions (called by the UI)

const actions = {
  async login(username, password, register) {
    if (!conn.isOpen)
      throw new Error('Not connected to the server yet — check Wi-Fi and the server URL.');
    return new Promise((resolve, reject) => {
      const frameId = conn.send(register ? 'AUTH_REGISTER' : 'AUTH_LOGIN', { username, password });
      if (!frameId) return reject(new Error('Invalid username or password format.'));
      pendingAuth = { resolve, reject, frameId };
      setTimeout(() => {
        if (pendingAuth?.frameId === frameId) {
          pendingAuth = null;
          reject(new Error('No answer from the server.'));
        }
      }, 15000);
    });
  },

  logout() {
    conn.send('BYE', { reason: 'logout' });
    const uid = session.me?.userId;
    session = { token: null, me: null };
    LS.del('token');
    LS.del('me');
    if (uid) wipeLocalData(uid);
    state.reset();
    ui.showLogin();
    setTimeout(() => conn.recycle('logout'), 100);
  },

  async send(cid, raw) {
    const text = raw.trim();
    const c = state.convs.get(cid);
    if (!text || !c) return false;
    if (utf8Length(text) > 4096) {
      ui.toast('Message too long (max 4096 bytes)');
      return false;
    }
    const item = {
      clientMsgId: uuid(),
      conversationId: cid,
      clientTs: Math.round(conn.serverNow()),
      text,
    };
    if (c.encrypted) {
      const key = keys.get(cid);
      if (!key) {
        ui.toast('This chat is encrypted — enter the passphrase first');
        return false;
      }
      Object.assign(item, E2E.encryptText(text, key));
    } else {
      item.body = text;
    }
    await outbox.add(item);
    return true;
  },

  typing(cid, on) {
    if (conn.ready) conn.send('TYPING', { conversationId: cid, typing: on });
  },

  openDirect(peerUserId) {
    const existing = [...state.convs.values()].find(
      (c) => c.kind === 'direct' && c.members.some((m) => m.userId === peerUserId),
    );
    if (existing) return ui.openConversation(existing.conversationId);
    const id = conn.send('DIRECT_OPEN', { peerUserId });
    if (id) pendingOpen.add(id);
    else ui.toast('Offline — try again when connected');
  },

  createGroup(name, memberIds) {
    if (!name) return ui.toast('Give the group a name');
    const id = conn.send('GROUP_CREATE', { name, memberIds });
    if (id) pendingOpen.add(id);
    else ui.toast('Offline — try again when connected');
  },

  addMember(cid, userId) {
    conn.send('GROUP_JOIN', { conversationId: cid, userIds: [userId] });
  },
  removeMember(cid, userId) {
    conn.send('GROUP_LEAVE', { conversationId: cid, userId });
  },
  leaveGroup(cid) {
    conn.send('GROUP_LEAVE', { conversationId: cid });
  },
  renameGroup(cid, name) {
    if (name) conn.send('GROUP_UPDATE', { conversationId: cid, name });
  },
  setEncrypted(cid, encrypted) {
    if (!conn.send('CONV_SETTINGS', { conversationId: cid, encrypted }))
      ui.toast('Offline — try again when connected');
  },

  async setPassphrase(cid, passphrase) {
    const c = state.convs.get(cid);
    if (!c) return;
    await new Promise((r) => setTimeout(r, 30)); // let the "deriving…" toast paint first
    const t0 = performance.now();
    const key = E2E.deriveKey(passphrase, c.salt);
    keys.set(cid, key);
    LS.set(keyName(c), E2E.keyToBase64(key));
    decryptCache.clear();
    ui.toast(`Key set (ID ${E2E.keyFingerprint(key)}, ${Math.round(performance.now() - t0)} ms)`);
    state.notify();
  },
  forgetKey(cid) {
    const c = state.convs.get(cid);
    keys.delete(cid);
    if (c) LS.del(keyName(c));
    decryptCache.clear();
    state.notify();
  },
  hasKey: (cid) => keys.has(cid),
  keyId: (cid) => (keys.has(cid) ? E2E.keyFingerprint(keys.get(cid)) : ''),

  switchProtocol(p) {
    LS.set('protocol', p);
    conn.switchProtocol(p);
    state.notify();
    ui.toast(`Switching to ${conn.label}…`);
  },

  loadOlder: (cid) => sync?.loadOlder(cid) ?? false,
  isLoadingOlder: (cid) => sync?.loadingOlder.has(cid) ?? false,
  isSyncing: () => sync?.syncing ?? false,
  syncStats: () =>
    sync
      ? `${sync.stats.syncs} syncs · ${sync.stats.replayed} replayed · ${sync.stats.gapsDetected} gaps · ${sync.stats.duplicatesIgnored} dups ignored`
      : '–',
  queuedCount: () => outbox?.size ?? 0,
  pendingFor: (cid) => outbox?.forConversation(cid) ?? [],
  retry: (id) => outbox?.retry(id),
  discard: (id) => outbox?.discard(id),
  textOf,
  markRead,
  setOpenConversation(cid) {
    openCid = cid;
  },
  deviceId: () => deviceId,
  getSetting: (k, d) => LS.get(`setting:${k}`, d),
  setSetting: (k, v) => LS.set(`setting:${k}`, v),
  renderDiagnostics: (el) => diagnostics.render(el),
};

const ui = createUI({ state, conn, actions });
const diagnostics = createDiagnostics({ conn, getUser: () => state.me, deviceId });

// Read-only handle for debugging from DevTools and for the browser end-to-end test.
window.__chat = {
  state,
  conn,
  get outbox() {
    return outbox;
  },
  get sync() {
    return sync;
  },
};

// ------------------------------------------------------------------ boot

(async () => {
  if (session.token && session.me) {
    await initUserData(session.me);
    ui.showMain(); // cached chats render immediately, even offline
  } else {
    ui.showLogin();
  }
  conn.connect();
})();
