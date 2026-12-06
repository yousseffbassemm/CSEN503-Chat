/**
 * End-to-end encryption tests (additional feature: symmetric E2E encryption).
 * Uses the browser's crypto module (client/js/crypto.js) in Node with the same TweetNaCl.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import nacl from 'tweetnacl';
import { startTestServer } from './helpers/testServer.js';
import { waitUntil } from '../tools/lib/nodeClient.js';

globalThis.nacl = nacl;
const C = await import('../client/js/crypto.js');

let ts;
before(async () => {
  ts = await startTestServer();
});
after(async () => {
  await ts.stop();
});

test('PBKDF2-HMAC-SHA512 implementation matches Node’s reference', () => {
  const salt = nodeCrypto.randomBytes(16);
  for (const [pw, it, len] of [
    ['pass', 1, 32],
    ['pässwörd', 1000, 32],
    ['x'.repeat(300), 3, 100],
  ]) {
    const ours = Buffer.from(C.pbkdf2Sha512(new TextEncoder().encode(pw), salt, it, len));
    assert.ok(
      ours.equals(nodeCrypto.pbkdf2Sync(pw, salt, it, len, 'sha512')),
      `${pw.slice(0, 8)} ${it}`,
    );
  }
});

test('encrypt → decrypt round trip; wrong key or tampering returns null', () => {
  const salt = nodeCrypto.randomBytes(16).toString('base64');
  const key = C.deriveKey('shared secret', salt, 1000);
  const wrong = C.deriveKey('other secret', salt, 1000);
  const { ciphertext, nonce } = C.encryptText('meet at 5 🕔', key);
  assert.equal(C.decryptText(ciphertext, nonce, key), 'meet at 5 🕔');
  assert.equal(C.decryptText(ciphertext, nonce, wrong), null);
  const bytes = Buffer.from(ciphertext, 'base64');
  bytes[0] ^= 1;
  assert.equal(C.decryptText(bytes.toString('base64'), nonce, key), null);
  const again = C.encryptText('meet at 5 🕔', key);
  assert.notEqual(again.nonce, nonce, 'fresh random nonce per message');
  assert.notEqual(again.ciphertext, ciphertext);
});

test('same passphrase + same conversation salt → same key on every device', () => {
  const salt = nodeCrypto.randomBytes(16).toString('base64');
  assert.equal(
    C.keyFingerprint(C.deriveKey('abc', salt, 500)),
    C.keyFingerprint(C.deriveKey('abc', salt, 500)),
  );
  const salt2 = nodeCrypto.randomBytes(16).toString('base64');
  assert.notEqual(
    C.keyFingerprint(C.deriveKey('abc', salt, 500)),
    C.keyFingerprint(C.deriveKey('abc', salt2, 500)),
  );
});

test('server stores and forwards ciphertext only — plaintext never reaches the DB', async () => {
  const a = await ts.user('e2e_a');
  const b = await ts.user('e2e_b', { protocol: 'lmp' });
  const conv = await a.openDirect(b.user.id);
  const on = b.waitFor('CONV_UPDATE', (f) => f.payload.conversation.encrypted);
  a.send('CONV_SETTINGS', { conversationId: conv.conversationId, encrypted: true });
  const salt = (await on).payload.conversation.salt;
  const keyA = C.deriveKey('correct horse battery staple', salt, 2000);
  const keyB = C.deriveKey('correct horse battery staple', salt, 2000);

  const SECRET = 'the exam answers are in drawer 3';
  await a.sendMessage(conv.conversationId, C.encryptText(SECRET, keyA));
  await waitUntil(() => b.received.some((m) => m.ciphertext));
  const m = b.received.find((x) => x.ciphertext);
  assert.equal(m.body, undefined);
  assert.equal(C.decryptText(m.ciphertext, m.nonce, keyB), SECRET);

  const rows = ts.server.db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? AND kind = ?')
    .all(conv.conversationId, 'text');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, null);
  assert.equal(rows[0].encrypted, 1);
  const dump = JSON.stringify(ts.server.db.prepare('SELECT * FROM messages').all());
  assert.ok(!dump.includes('drawer'), 'no plaintext anywhere in the messages table');
  const raw = await fetch(`http://127.0.0.1:${ts.ports.http}/api/debug/messages`).then((r) =>
    r.json(),
  );
  assert.ok(raw.some((r) => r.encrypted === 1 && r.body === null && r.ciphertext));
});

test('LMP sets the ENCRYPTED header flag for encrypted messages', async () => {
  const { encode, Flags } = await import('../shared/protocol/binaryCodec.js');
  const key = C.deriveKey('k', nodeCrypto.randomBytes(16).toString('base64'), 10);
  const f = encode({
    type: 'SEND',
    id: 1,
    payload: {
      clientMsgId: '12345678',
      conversationId: 1,
      clientTs: 1,
      ...C.encryptText('x', key),
    },
  });
  assert.ok(f[4] & Flags.ENCRYPTED);
});
