/**
 * Storage tests against BOTH SQLite drivers (better-sqlite3 and the built-in node:sqlite
 * fallback), so the project works even where the native addon cannot be built.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/db/database.js';
import { createMessageStore } from '../server/core/messageStore.js';

const drivers = ['node:sqlite'];
try {
  (await import('node:module')).createRequire(import.meta.url)('better-sqlite3');
  drivers.push('better-sqlite3');
} catch {}

for (const driver of drivers) {
  test(`[${driver}] seq is gap-free, append is idempotent, receipts are monotonic`, () => {
    const db = openDatabase(':memory:', { driver });
    assert.equal(db.driver, driver);
    const now = Date.now();
    db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(
      'u1',
      'h',
      now,
    );
    db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(
      'u2',
      'h',
      now,
    );
    const store = createMessageStore(db);
    const { id: cid } = store.getOrCreateDirect(1, 2);
    assert.equal(store.getOrCreateDirect(2, 1).id, cid);
    const seqs = [];
    for (let i = 0; i < 5; i++)
      seqs.push(
        store.appendMessage({
          conversationId: cid,
          senderId: 1,
          clientMsgId: `m${i}-xxxxxx`,
          body: `b${i}`,
          clientTs: now,
        }).message.seq,
      );
    assert.deepEqual(seqs, [1, 2, 3, 4, 5]);
    const dup = store.appendMessage({
      conversationId: cid,
      senderId: 1,
      clientMsgId: 'm2-xxxxxx',
      body: 'again',
      clientTs: now,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.message.seq, 3);
    assert.equal(dup.message.body, 'b2');
    assert.deepEqual(
      store.messagesAfter(cid, 3, 10).map((m) => m.seq),
      [4, 5],
    );
    assert.deepEqual(
      store.messagesBefore(cid, 4, 2).map((m) => m.seq),
      [2, 3],
    );
    assert.equal(store.markDelivered(cid, 2, 3), 3);
    assert.equal(store.markDelivered(cid, 2, 2), false, 'never goes backwards');
    assert.equal(store.markRead(cid, 2, 99), 5, 'clamped to last seq');
    const view = store.conversationView(cid);
    assert.deepEqual(
      view.members.find((m) => m.userId === 2),
      { userId: 2, deliveredSeq: 5, readSeq: 5 },
    );
    db.close();
  });

  test(`[${driver}] a failed transaction rolls back (no half-written message)`, () => {
    const db = openDatabase(':memory:', { driver });
    db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(
      'u1',
      'h',
      1,
    );
    const store = createMessageStore(db);
    const gid = store.createGroup('g', 1, []);
    assert.throws(() =>
      db.transaction(() => {
        store.appendMessage({
          conversationId: gid,
          senderId: 1,
          clientMsgId: 'rollback-1',
          body: 'x',
          clientTs: 1,
        });
        throw new Error('boom');
      }),
    );
    assert.equal(store.getConversation(gid).last_seq, 0);
    assert.equal(store.counts().messages, 0);
    db.close();
  });
}
