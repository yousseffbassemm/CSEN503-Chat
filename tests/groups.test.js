/**
 * Group chat tests (additional feature: group chat).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers/testServer.js';
import { waitUntil } from '../tools/lib/nodeClient.js';
import { ErrorCode } from '../shared/protocol/errors.js';

let ts;
let alice;
let bob;
let carol;
let dave;
before(async () => {
  ts = await startTestServer();
  alice = await ts.user('g_alice');
  bob = await ts.user('g_bob');
  carol = await ts.user('g_carol', { protocol: 'lmp' });
  dave = await ts.user('g_dave', { protocol: 'lmp', transport: 'tcp' });
});
after(async () => {
  await ts.stop();
});

const texts = (c, cid) =>
  c.received.filter((m) => m.conversationId === cid && m.kind === 'text').map((m) => m.body);

test('create a group: owner + members, every member is told, system message appears', async () => {
  const g = await alice.createGroup('Project team', [bob.user.id, carol.user.id]);
  assert.equal(g.kind, 'group');
  assert.equal(g.ownerId, alice.user.id);
  assert.deepEqual(
    g.members.map((m) => m.userId).sort(),
    [alice.user.id, bob.user.id, carol.user.id].sort(),
  );
  await waitUntil(() =>
    bob.byType
      .get('CONV_UPDATE')
      ?.some((f) => f.payload.conversation.conversationId === g.conversationId),
  );
  await waitUntil(() =>
    carol.received.some((m) => m.kind === 'system' && m.body.includes('created the group')),
  );
});

test('fan-out to all members; non-members are refused (FORBIDDEN)', async () => {
  const g = await alice.createGroup('fanout', [bob.user.id, carol.user.id]);
  await bob.sendMessage(g.conversationId, 'hello group');
  await waitUntil(
    () =>
      texts(alice, g.conversationId).length === 1 && texts(carol, g.conversationId).length === 1,
  );
  assert.equal(texts(dave, g.conversationId).length, 0);
  await assert.rejects(
    dave.request(
      'SEND',
      {
        clientMsgId: '12345678-z',
        conversationId: g.conversationId,
        body: 'let me in',
        clientTs: 1,
      },
      'ACK',
    ),
    (e) => e.frame.payload.code === ErrorCode.FORBIDDEN,
  );
});

test('add a member: they get the conversation and its history via sync', async () => {
  const g = await alice.createGroup('growing', [bob.user.id]);
  await alice.sendMessage(g.conversationId, 'before dave joined');
  const upd = dave.waitFor(
    'CONV_UPDATE',
    (f) => f.payload.conversation.conversationId === g.conversationId,
  );
  bob.send('GROUP_JOIN', { conversationId: g.conversationId, userIds: [dave.user.id] });
  await upd;
  await dave.sync({}, [g.conversationId]);
  assert.ok(texts(dave, g.conversationId).includes('before dave joined'));
  await alice.sendMessage(g.conversationId, 'welcome dave');
  await waitUntil(() => texts(dave, g.conversationId).includes('welcome dave'));
});

test('only the owner can remove others; anyone can leave; owner leaving hands over ownership', async () => {
  const g = await alice.createGroup('perm', [bob.user.id, carol.user.id]);
  await assert.rejects(
    bob.request(
      'GROUP_LEAVE',
      { conversationId: g.conversationId, userId: carol.user.id },
      'CONV_UPDATE',
    ),
    (e) => e.frame.payload.code === ErrorCode.FORBIDDEN,
  );
  const removed = carol.waitFor(
    'CONV_UPDATE',
    (f) => f.payload.removed && f.payload.conversation.conversationId === g.conversationId,
  );
  alice.send('GROUP_LEAVE', { conversationId: g.conversationId, userId: carol.user.id });
  await removed;
  const handover = bob.waitFor(
    'CONV_UPDATE',
    (f) =>
      f.payload.conversation.conversationId === g.conversationId &&
      f.payload.conversation.ownerId === bob.user.id,
  );
  alice.send('GROUP_LEAVE', { conversationId: g.conversationId });
  const conv = (await handover).payload.conversation;
  assert.deepEqual(
    conv.members.map((m) => m.userId),
    [bob.user.id],
  );
});

test('rename broadcasts CONV_UPDATE with the new name', async () => {
  const g = await alice.createGroup('old name', [bob.user.id]);
  const upd = bob.waitFor('CONV_UPDATE', (f) => f.payload.conversation.name === 'new name');
  alice.send('GROUP_UPDATE', { conversationId: g.conversationId, name: 'new name' });
  await upd;
});

test('typing indicators reach other members only (ephemeral, not stored)', async () => {
  const g = await alice.createGroup('typing', [bob.user.id]);
  const t = bob.waitFor('TYPING');
  alice.send('TYPING', { conversationId: g.conversationId, typing: true });
  assert.deepEqual((await t).payload, {
    conversationId: g.conversationId,
    typing: true,
    userId: alice.user.id,
  });
});

test('direct chat: opening twice returns the same conversation; cannot open with yourself', async () => {
  const c1 = await alice.openDirect(dave.user.id);
  const c2 = await dave.openDirect(alice.user.id);
  assert.equal(c1.conversationId, c2.conversationId);
  assert.equal(c1.kind, 'direct');
  await assert.rejects(alice.openDirect(alice.user.id), /VALIDATION/);
});
