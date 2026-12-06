/**
 * Codec tests: both application-layer protocols round-trip every message type, and reject
 * malformed input with the right error code (never a crash).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as J from '../shared/protocol/jsonCodec.js';
import * as B from '../shared/protocol/binaryCodec.js';
import { crc32 } from '../shared/protocol/crc32.js';
import { ErrorCode } from '../shared/protocol/errors.js';
import { MESSAGE_TYPES, LIMITS } from '../shared/protocol/schema.js';

const b64 = (n, fill = 1) => Buffer.alloc(n, fill).toString('base64');
const now = Date.now();
const MESSAGE = {
  serverMsgId: 2 ** 40 + 7,
  conversationId: 3,
  seq: 9,
  senderId: 2,
  clientMsgId: 'c0ffee00-1111',
  kind: 'text',
  body: 'héllo wörld 👋',
  clientTs: now,
  serverTs: now + 3,
};
const CONV = {
  conversationId: 1,
  kind: 'group',
  name: 'Team',
  ownerId: 1,
  lastSeq: 5,
  encrypted: true,
  salt: b64(16),
  createdAt: now,
  members: [
    { userId: 1, deliveredSeq: 5, readSeq: 4 },
    { userId: 2, deliveredSeq: 3, readSeq: 0 },
  ],
};

/** One valid sample payload per message type. */
const SAMPLES = {
  HELLO: { token: 'tok', deviceId: 'dev-1', protocolVersion: 1, clientName: 'test' },
  HELLO_ACK: {
    userId: 1,
    username: 'alice',
    serverTime: now,
    heartbeatMs: 15000,
    connectionId: 4,
    protocol: 'lmp-ws',
    conversations: [CONV],
    users: [{ userId: 1, username: 'alice', online: true, lastSeen: now }],
  },
  AUTH_REGISTER: { username: 'alice', password: 'secret1' },
  AUTH_LOGIN: { username: 'alice', password: 'secret1' },
  AUTH_RESULT: { ok: true, token: 'abc', userId: 1, username: 'alice' },
  SEND: { clientMsgId: '12345678-aaaa', conversationId: 3, body: 'hi', clientTs: now, attempt: 2 },
  ACK: {
    clientMsgId: '12345678-aaaa',
    serverMsgId: 77,
    conversationId: 3,
    seq: 10,
    serverTs: now,
    duplicate: false,
  },
  DELIVER: { message: MESSAGE },
  DELIVERY_RECEIPT: { conversationId: 3, upToSeq: 9, userId: 2, e2eMs: 12 },
  READ_RECEIPT: { conversationId: 3, upToSeq: 9 },
  SYNC_REQUEST: { cursors: [{ conversationId: 3, lastSeq: 4 }], pageSize: 50, scope: [3] },
  SYNC_RESPONSE: {
    conversationId: 3,
    messages: [
      MESSAGE,
      { ...MESSAGE, seq: 10, serverMsgId: 8, body: undefined, ciphertext: b64(40), nonce: b64(24) },
    ],
    hasMore: false,
    history: false,
    done: true,
    requestId: 5,
  },
  HISTORY_REQUEST: { conversationId: 3, beforeSeq: 9, limit: 20 },
  TYPING: { conversationId: 3, typing: true, userId: 2 },
  PRESENCE: { userId: 2, username: 'bob', online: false, lastSeen: now },
  GROUP_CREATE: { name: 'Team', memberIds: [2, 3, 4] },
  GROUP_JOIN: { conversationId: 3, userIds: [5] },
  GROUP_LEAVE: { conversationId: 3, userId: 5 },
  GROUP_UPDATE: { conversationId: 3, name: 'New name' },
  CONV_UPDATE: { conversation: CONV, removed: false, requestId: 2 },
  DIRECT_OPEN: { peerUserId: 2 },
  CONV_SETTINGS: { conversationId: 3, encrypted: true },
  PING: { t0: now },
  PONG: { t0: now, t1: now + 1, t2: now + 2 },
  BYE: { reason: 'bye' },
  ERROR: { code: 4, name: 'VALIDATION', message: 'bad', refId: 3 },
};
// drop undefined keys (JSON would drop them anyway)
SAMPLES.SYNC_RESPONSE.messages = SAMPLES.SYNC_RESPONSE.messages.map((m) =>
  JSON.parse(JSON.stringify(m)),
);

function expectCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code} (${err.message})`);
    return true;
  });
}

test('every message type has a sample (keeps this test complete)', () => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), Object.keys(MESSAGE_TYPES).sort());
});

for (const [type, payload] of Object.entries(SAMPLES)) {
  test(`round-trip ${type} through JSON-WS and LMP, both decode to the same object`, () => {
    const frame = { type, id: 42, ts: now, payload };
    const fromJson = J.decode(J.encode(frame));
    const fromLmp = B.decode(B.encode(frame));
    assert.deepEqual(fromJson.payload, payload);
    assert.deepEqual(fromLmp.payload, payload);
    assert.equal(fromLmp.type, type);
    assert.equal(fromLmp.id, 42);
    assert.equal(fromLmp.ts, now);
  });
}

test('CRC32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('LMP header layout: magic, version, type code, flags, length, CRC', () => {
  const enc = B.encode({
    type: 'SEND',
    id: 7,
    ts: now,
    payload: {
      clientMsgId: '12345678',
      conversationId: 1,
      ciphertext: b64(20),
      nonce: b64(24),
      clientTs: now,
    },
  });
  const v = new DataView(enc.buffer, enc.byteOffset, enc.byteLength);
  assert.equal(v.getUint16(0), 0x4c4d);
  assert.equal(enc[2], 1);
  assert.equal(enc[3], MESSAGE_TYPES.SEND.code);
  assert.equal(enc[4], B.Flags.ENCRYPTED | B.Flags.ACK_REQUIRED);
  assert.equal(v.getUint32(6), 7);
  assert.equal(v.getUint32(18), enc.length - B.OVERHEAD);
  assert.equal(v.getUint32(enc.length - 4), crc32(enc, 0, enc.length - 4));
});

test('LMP is smaller than JSON for the same message', () => {
  const frame = { type: 'DELIVER', id: 1, ts: now, payload: { message: MESSAGE } };
  assert.ok(B.encode(frame).length < Buffer.byteLength(J.encode(frame)));
});

test('JSON-WS rejects malformed frames with precise error codes', () => {
  expectCode(() => J.decode('{not json'), ErrorCode.BAD_FRAME);
  expectCode(() => J.decode('[1,2]'), ErrorCode.BAD_FRAME);
  expectCode(() => J.decode(Buffer.from('{}')), ErrorCode.BAD_FRAME);
  expectCode(
    () => J.decode('{"v":9,"type":"PING","id":1,"ts":1,"payload":{"t0":1}}'),
    ErrorCode.UNSUPPORTED_VERSION,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"FOO","id":1,"ts":1,"payload":{}}'),
    ErrorCode.UNKNOWN_TYPE,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"toString","id":1,"ts":1,"payload":{}}'),
    ErrorCode.UNKNOWN_TYPE,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":-1,"ts":1,"payload":{"t0":1}}'),
    ErrorCode.BAD_FRAME,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":1,"ts":1,"payload":{"t0":1},"x":1}'),
    ErrorCode.BAD_FRAME,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":1,"ts":1,"payload":{"t0":"1"}}'),
    ErrorCode.VALIDATION,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":1,"ts":1,"payload":{}}'),
    ErrorCode.VALIDATION,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":1,"ts":1,"payload":{"t0":1,"extra":2}}'),
    ErrorCode.VALIDATION,
  );
  expectCode(
    () => J.decode('{"v":1,"type":"PING","id":1,"ts":1,"payload":{"t0":1,"__proto__":{}}}'),
    ErrorCode.VALIDATION,
  );
});

test('SEND rules: body XOR ciphertext, nonce must be 24 bytes, body not empty', () => {
  const base = { clientMsgId: '12345678', conversationId: 1, clientTs: 1 };
  const enc = (p) => () => J.encode({ type: 'SEND', id: 1, payload: { ...base, ...p } });
  expectCode(enc({}), ErrorCode.VALIDATION);
  expectCode(enc({ body: '' }), ErrorCode.VALIDATION);
  expectCode(enc({ body: 'x', ciphertext: b64(20), nonce: b64(24) }), ErrorCode.VALIDATION);
  expectCode(enc({ ciphertext: b64(20) }), ErrorCode.VALIDATION);
  expectCode(enc({ ciphertext: b64(20), nonce: b64(12) }), ErrorCode.VALIDATION);
  expectCode(enc({ body: 'x'.repeat(LIMITS.maxBodyBytes + 1) }), ErrorCode.TOO_LARGE);
  expectCode(enc({ body: 'x', clientMsgId: 'short' }), ErrorCode.VALIDATION);
});

test('oversize frames are rejected by both protocols', () => {
  const big = 'x'.repeat(LIMITS.maxFramePayload + 10);
  expectCode(() => J.decode(big), ErrorCode.TOO_LARGE);
  const frame = B.encode({ type: 'PING', id: 1, payload: { t0: 1 } });
  new DataView(frame.buffer).setUint32(18, LIMITS.maxFramePayload + 1);
  expectCode(() => B.decode(frame), ErrorCode.TOO_LARGE);
});

test('LMP rejects corruption: CRC, magic, version, length, flags, reserved, unknown type/tag', () => {
  const good = () => B.encode({ type: 'PING', id: 3, ts: now, payload: { t0: 5 } });
  let f = good();
  f[f.length - 6] ^= 0xff; // flip a payload byte
  expectCode(() => B.decode(f), ErrorCode.BAD_CRC);
  f = good();
  f[0] = 0x00;
  expectCode(() => B.decode(f), ErrorCode.BAD_MAGIC);
  f = good();
  f[2] = 9;
  expectCode(() => B.decode(f), ErrorCode.UNSUPPORTED_VERSION);
  expectCode(() => B.decode(good().subarray(0, 10)), ErrorCode.BAD_FRAME);
  expectCode(() => B.decode('text'), ErrorCode.BAD_FRAME);

  // Re-sign a modified frame so only the semantic check fails (not the CRC).
  const resign = (mut) => {
    const x = good();
    mut(x);
    new DataView(x.buffer).setUint32(x.length - 4, crc32(x, 0, x.length - 4));
    return x;
  };
  expectCode(() => B.decode(resign((x) => (x[3] = 0x6a))), ErrorCode.UNKNOWN_TYPE);
  expectCode(
    () => B.decode(resign((x) => (x[4] = B.Flags.COMPRESSED))),
    ErrorCode.UNSUPPORTED_FLAG,
  );
  expectCode(() => B.decode(resign((x) => (x[4] = 0x80))), ErrorCode.BAD_FRAME);
  expectCode(() => B.decode(resign((x) => (x[5] = 1))), ErrorCode.BAD_FRAME);
  expectCode(() => B.decode(resign((x) => (x[22] = 9))), ErrorCode.VALIDATION); // unknown TLV tag
  expectCode(() => B.decode(resign((x) => (x[23] = 4))), ErrorCode.VALIDATION); // u64 with wrong width
});

test('LMP decode errors carry the offending frame id (refId)', () => {
  const f = B.encode({ type: 'PING', id: 1234, payload: { t0: 1 } });
  f[f.length - 6] ^= 1;
  assert.throws(
    () => B.decode(f),
    (e) => e.refId === 1234,
  );
});
