/**
 * Registration / login / session tests (additional feature: registration + persistence).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers/testServer.js';
import { ErrorCode } from '../shared/protocol/errors.js';
import { waitUntil } from '../tools/lib/nodeClient.js';

let ts;
before(async () => {
  ts = await startTestServer();
});
after(async () => {
  await ts.stop();
});

test('register → token → HELLO; password is stored as a bcrypt hash and token as SHA-256', async () => {
  const c = await ts.client();
  const r = await c.register('auth_alice', 'correct horse');
  assert.equal(r.ok, true);
  assert.ok(r.token.length >= 40);
  const ack = await c.hello();
  assert.equal(ack.username, 'auth_alice');
  const row = ts.server.db
    .prepare('SELECT password_hash FROM users WHERE username = ?')
    .get('auth_alice');
  assert.match(row.password_hash, /^\$2[aby]\$/);
  const sess = ts.server.db.prepare('SELECT token_hash FROM sessions').all();
  assert.ok(sess.every((s) => s.token_hash !== r.token && /^[0-9a-f]{64}$/.test(s.token_hash)));
});

test('duplicate username (case-insensitive) is refused', async () => {
  const c = await ts.client();
  await c.register('Dup_User', 'pw12345');
  const c2 = await ts.client();
  await assert.rejects(c2.register('dup_user', 'pw12345'), /taken/);
});

test('wrong password and unknown user both fail with the same message', async () => {
  const c = await ts.client();
  await c.register('auth_bob', 'right-pass');
  const d = await ts.client();
  await assert.rejects(d.login('auth_bob', 'wrong-pass'), /invalid username or password/);
  await assert.rejects(d.login('nobody_here', 'whatever'), /invalid username or password/);
});

test('invalid token on HELLO → AUTH_FAILED', async () => {
  const c = await ts.client();
  await assert.rejects(
    c.hello('not-a-real-token'),
    (e) => e.frame.payload.code === ErrorCode.AUTH_FAILED,
  );
});

test('invalid username format is a VALIDATION error (client codec and server both refuse it)', async () => {
  const c = await ts.client();
  assert.throws(
    () => c.send('AUTH_REGISTER', { username: 'a b', password: 'xxxx' }),
    /invalid format/,
  );
  const err = c.waitFor('ERROR');
  c.sendRaw(
    JSON.stringify({
      v: 1,
      type: 'AUTH_REGISTER',
      id: 9,
      ts: 1,
      payload: { username: 'a b', password: 'xxxx' },
    }),
  );
  assert.equal((await err).payload.code, ErrorCode.VALIDATION);
});

test('the same token works from a second device; history is available there (persistence)', async () => {
  const a = await ts.user('persist_a');
  const b = await ts.user('persist_b');
  const conv = await a.openDirect(b.user.id);
  await a.sendMessage(conv.conversationId, 'remember me');
  const newPhone = await ts.client();
  await newPhone.login('persist_b', 'password123');
  const ack = await newPhone.hello();
  assert.ok(ack.conversations.some((c) => c.conversationId === conv.conversationId));
  await newPhone.sync({});
  assert.ok(newPhone.received.some((m) => m.body === 'remember me'));
});

test('BYE {reason: "logout"} revokes the session token', async () => {
  const c = await ts.user('logout_user');
  const token = c.token;
  c.send('BYE', { reason: 'logout' });
  await waitUntil(() => !c.open);
  const d = await ts.client();
  await assert.rejects(d.hello(token), (e) => e.frame.payload.code === ErrorCode.AUTH_FAILED);
});

test('presence: others see a user come online and go offline', async () => {
  const watcher = await ts.user('pres_watch');
  const p = watcher.waitFor('PRESENCE', (f) => f.payload.online);
  const x = await ts.user('pres_x');
  assert.equal((await p).payload.userId, x.user.id);
  const off = watcher.waitFor(
    'PRESENCE',
    (f) => !f.payload.online && f.payload.userId === x.user.id,
  );
  await x.close();
  assert.ok((await off).payload.lastSeen > 0);
});

test('data survives a server restart (SQLite persistence)', async () => {
  const s1 = await startTestServer();
  const dbPath = s1.server.config.dbPath;
  const a = await s1.user('restart_a');
  const b = await s1.user('restart_b');
  const conv = await a.openDirect(b.user.id);
  await a.sendMessage(conv.conversationId, 'still here after restart');
  const token = b.token;
  a.destroy();
  b.destroy();
  await s1.server.stop();
  const s2 = await startTestServer({ dbPath });
  try {
    const b2 = await s2.client();
    await b2.hello(token);
    await b2.sync({});
    assert.ok(b2.received.some((m) => m.body === 'still here after restart'));
  } finally {
    await s2.stop();
  }
});
