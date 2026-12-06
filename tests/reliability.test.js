/**
 * Reliability tests — the grading items "no message loss", "no message duplication" and
 * "instant synchronization when clients reconnect from offline mode".
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startTestServer } from './helpers/testServer.js';
import { waitUntil } from '../tools/lib/nodeClient.js';

let ts;
before(async () => {
  ts = await startTestServer();
});
after(async () => {
  await ts.stop();
});

test('dedup: the same clientMsgId sent 5 times is stored once and delivered once', async () => {
  const a = await ts.user('dedup_a');
  const b = await ts.user('dedup_b');
  const conv = await a.openDirect(b.user.id);
  const clientMsgId = randomUUID();
  const acks = [];
  for (let i = 1; i <= 5; i++)
    acks.push(await a.sendMessage(conv.conversationId, 'only once', { clientMsgId, attempt: i }));

  assert.equal(
    new Set(acks.map((x) => x.serverMsgId)).size,
    1,
    'every ACK names the same stored message',
  );
  assert.equal(new Set(acks.map((x) => x.seq)).size, 1);
  assert.deepEqual(
    acks.map((x) => x.duplicate),
    [false, true, true, true, true],
  );
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    b.received.filter((m) => m.clientMsgId === clientMsgId).length,
    1,
    'recipient got it exactly once',
  );
  const rows = ts.server.db
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE client_msg_id = ?')
    .get(clientMsgId);
  assert.equal(rows.n, 1, 'stored exactly once');
  assert.equal(ts.server.metrics.counters.duplicatesRejected, 4);
  assert.equal(ts.server.metrics.counters.retransmitsReceived, 4);
});

test('dedup survives the in-memory cache (DB UNIQUE constraint is the source of truth)', async () => {
  const a = await ts.user('dedup2_a');
  const b = await ts.user('dedup2_b');
  const conv = await a.openDirect(b.user.id);
  const clientMsgId = randomUUID();
  const first = await a.sendMessage(conv.conversationId, 'x', { clientMsgId });
  ts.server.svc.dedup.map.clear(); // simulate a server restart (cache lost, DB kept)
  const again = await a.sendMessage(conv.conversationId, 'x', { clientMsgId, attempt: 2 });
  assert.equal(again.duplicate, true);
  assert.equal(again.serverMsgId, first.serverMsgId);
});

test('offline sync: B offline, A sends 20, B reconnects and gets exactly 20, in order, no dups', async () => {
  const a = await ts.user('sync_a');
  let b = await ts.user('sync_b');
  const conv = await a.openDirect(b.user.id);
  const cid = conv.conversationId;
  await a.sendMessage(cid, 'before going offline');
  await waitUntil(() => b.received.length === 1);
  const lastSeq = b.received[0].seq;
  const token = b.token;
  const deviceId = b.deviceId;
  b.destroy(); // phone goes into airplane mode — abrupt, no BYE

  for (let i = 0; i < 20; i++) await a.sendMessage(cid, `offline #${i}`);

  b = await ts.client({ deviceId }); // same phone comes back
  await b.hello(token);
  await b.sync({ [cid]: lastSeq });
  const got = b.received.filter((m) => m.conversationId === cid);
  assert.equal(got.length, 20, 'exactly the 20 missed messages');
  assert.deepEqual(
    got.map((m) => m.body),
    Array.from({ length: 20 }, (_, i) => `offline #${i}`),
  );
  assert.deepEqual(
    got.map((m) => m.seq),
    Array.from({ length: 20 }, (_, i) => lastSeq + 1 + i),
    'gap-free seq order',
  );
  assert.equal(new Set(got.map((m) => m.serverMsgId)).size, 20, 'no duplicates');
  assert.ok(got.every((m) => m.via === 'sync'));
  assert.ok(ts.server.metrics.counters.reconnects >= 1);
});

test('sync paginates large backlogs without loss (250 messages, page size 100)', async () => {
  const a = await ts.user('page_a');
  const b = await ts.user('page_b');
  const conv = await a.openDirect(b.user.id);
  const token = b.token;
  b.destroy();
  for (let i = 0; i < 250; i++)
    a.send('SEND', {
      clientMsgId: randomUUID(),
      conversationId: conv.conversationId,
      body: `p${i}`,
      clientTs: Date.now(),
    });
  await waitUntil(() => (a.byType.get('ACK') ?? []).length >= 250, 10000);
  const b2 = await ts.client();
  await b2.hello(token);
  await b2.sync({ [conv.conversationId]: 0 });
  const pages = b2.byType
    .get('SYNC_RESPONSE')
    .filter((f) => f.payload.conversationId === conv.conversationId);
  assert.ok(pages.length >= 3, `expected ≥ 3 pages, got ${pages.length}`);
  const seqs = b2.received.map((m) => m.seq);
  assert.deepEqual(
    seqs,
    Array.from({ length: 250 }, (_, i) => i + 1),
  );
});

test('a new device without cursors gets the newest page, then older pages via HISTORY_REQUEST', async () => {
  const a = await ts.user('hist_a');
  const b = await ts.user('hist_b');
  const conv = await a.openDirect(b.user.id);
  for (let i = 1; i <= 80; i++) await a.sendMessage(conv.conversationId, `h${i}`);
  const fresh = await ts.client();
  await fresh.login('hist_b', 'password123');
  await fresh.hello();
  await fresh.sync({});
  const first = fresh.received.filter((m) => m.conversationId === conv.conversationId);
  assert.equal(first.length, 50, 'initial page = newest 50');
  assert.equal(first[0].seq, 31);
  const page = fresh.byType
    .get('SYNC_RESPONSE')
    .find((f) => f.payload.conversationId === conv.conversationId);
  assert.equal(page.payload.history, true);
  assert.equal(page.payload.hasMore, true);
  const older = await fresh.request(
    'HISTORY_REQUEST',
    { conversationId: conv.conversationId, beforeSeq: 31, limit: 50 },
    'SYNC_RESPONSE',
    (f) => f.payload.done,
  );
  assert.deepEqual(
    older.payload.messages.map((m) => m.seq),
    Array.from({ length: 30 }, (_, i) => i + 1),
  );
  assert.equal(older.payload.hasMore, false);
});

test('no loss under load: 10 clients × 200 messages in one group, everyone receives everything exactly once', async () => {
  const clients = [];
  for (let i = 0; i < 10; i++)
    clients.push(await ts.user(`load_${i}`, { protocol: i % 2 ? 'lmp' : 'json' }));
  const group = await clients[0].createGroup(
    'load',
    clients.slice(1).map((c) => c.user.id),
  );
  const cid = group.conversationId;
  await waitUntil(() => clients.every((c) => (c.byType.get('CONV_UPDATE') ?? []).length > 0));
  for (const c of clients) c.received.length = 0;

  const PER = 200;
  await Promise.all(
    clients.map(async (c, ci) => {
      const acks = [];
      for (let i = 0; i < PER; i++) {
        acks.push(c.sendMessage(cid, `c${ci}-m${i}`, { timeoutMs: 30000 }));
        if (i % 20 === 19) await Promise.all(acks.splice(0)); // window of 20 in flight
      }
      await Promise.all(acks);
    }),
  );
  const expected = 9 * PER; // every other client's messages
  await waitUntil(
    () => clients.every((c) => c.received.filter((m) => m.kind === 'text').length >= expected),
    30000,
  );
  await new Promise((r) => setTimeout(r, 200)); // would any extra (duplicate) frames arrive?
  for (const [ci, c] of clients.entries()) {
    const texts = c.received.filter((m) => m.kind === 'text');
    assert.equal(texts.length, expected, `client ${ci} count`);
    assert.equal(
      new Set(texts.map((m) => m.serverMsgId)).size,
      expected,
      `client ${ci} has no duplicates`,
    );
    const seqs = texts.map((m) => m.seq);
    assert.ok(
      seqs.every((s, i) => i === 0 || s > seqs[i - 1]),
      `client ${ci} received in seq order`,
    );
  }
  const stored = ts.server.db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND kind = 'text'")
    .get(cid).n;
  assert.equal(stored, 10 * PER);
  const maxSeq = ts.server.db
    .prepare('SELECT MAX(seq) AS s, COUNT(*) AS n FROM messages WHERE conversation_id = ?')
    .get(cid);
  assert.equal(maxSeq.s, maxSeq.n, 'per-conversation seq is gap-free');
});

test('multi-device: both devices of a user receive the message; the sender’s other device too', async () => {
  const a1 = await ts.user('md_a');
  const a2 = await ts.client();
  await a2.login('md_a', 'password123');
  await a2.hello();
  const b = await ts.user('md_b');
  const conv = await b.openDirect(a1.user.id);
  await b.sendMessage(conv.conversationId, 'to both of your phones');
  await waitUntil(() => a1.received.length === 1 && a2.received.length === 1);
  await a1.sendMessage(conv.conversationId, 'from phone 1');
  await waitUntil(() => a2.received.length === 2);
  assert.equal(a2.received[1].body, 'from phone 1');
  assert.equal(a1.received.length, 1, 'sender device gets an ACK, not its own DELIVER');
});

test('receipts: cumulative delivered/read cursors reach the sender', async () => {
  const a = await ts.user('rc_a');
  const b = await ts.user('rc_b');
  const conv = await a.openDirect(b.user.id);
  const ack = await a.sendMessage(conv.conversationId, 'did you get this?');
  const d = a.waitFor('DELIVERY_RECEIPT');
  b.send('DELIVERY_RECEIPT', { conversationId: conv.conversationId, upToSeq: ack.seq, e2eMs: 5 });
  assert.deepEqual((await d).payload, {
    conversationId: conv.conversationId,
    upToSeq: ack.seq,
    userId: b.user.id,
  });
  const r = a.waitFor('READ_RECEIPT');
  b.send('READ_RECEIPT', { conversationId: conv.conversationId, upToSeq: 999 }); // clamped to last seq
  assert.equal((await r).payload.upToSeq, ack.seq);
});
