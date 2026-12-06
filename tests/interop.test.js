/**
 * Cross-protocol interop: the core is protocol-agnostic, so a JSON-WS client, an LMP-over-
 * WebSocket client and an LMP-over-raw-TCP client all chat in the same conversation.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers/testServer.js';
import { waitUntil } from '../tools/lib/nodeClient.js';

let ts;
before(async () => {
  ts = await startTestServer();
});
after(async () => {
  await ts.stop();
});

test('JSON-WS ↔ LMP-WS ↔ LMP-TCP exchange messages, all see identical content', async () => {
  const json = await ts.user('iop_json', { protocol: 'json', transport: 'ws' });
  const lmpWs = await ts.user('iop_lmpws', { protocol: 'lmp', transport: 'ws' });
  const lmpTcp = await ts.user('iop_lmptcp', { protocol: 'lmp', transport: 'tcp' });
  const g = await json.createGroup('mixed', [lmpWs.user.id, lmpTcp.user.id]);
  // The server sends CONV_UPDATE and then the "created the group" system message. Waiting for
  // CONV_UPDATE alone is not enough: under load the system message can arrive after we clear
  // `received` and be counted as a chat message. Wait for the system message itself (exactly
  // once per member), then clear.
  const systemMsgs = (c) =>
    c.received.filter((m) => m.conversationId === g.conversationId && m.kind === 'system');
  await waitUntil(() => [json, lmpWs, lmpTcp].every((c) => systemMsgs(c).length >= 1));
  for (const c of [json, lmpWs, lmpTcp])
    assert.equal(systemMsgs(c).length, 1, `${c.user.username}: creation notice once`);
  for (const c of [json, lmpWs, lmpTcp]) c.received.length = 0;

  await json.sendMessage(g.conversationId, 'from JSON 🌍');
  await lmpWs.sendMessage(g.conversationId, 'from LMP over WebSocket');
  await lmpTcp.sendMessage(g.conversationId, 'from LMP over raw TCP');
  await waitUntil(() => [json, lmpWs, lmpTcp].every((c) => c.received.length === 2));

  assert.deepEqual(
    json.received.map((m) => m.body),
    ['from LMP over WebSocket', 'from LMP over raw TCP'],
  );
  assert.deepEqual(
    lmpWs.received.map((m) => m.body),
    ['from JSON 🌍', 'from LMP over raw TCP'],
  );
  assert.deepEqual(
    lmpTcp.received.map((m) => m.body),
    ['from JSON 🌍', 'from LMP over WebSocket'],
  );
  const byProto = ts.server.sessions.countBy('protocolKey');
  assert.ok(byProto['json-ws'] >= 1 && byProto['lmp-ws'] >= 1 && byProto['lmp-tcp'] >= 1);
});

test('a user can switch protocol mid-conversation and resume via sync', async () => {
  const a = await ts.user('switch_a', { protocol: 'json' });
  const b = await ts.user('switch_b');
  const conv = await b.openDirect(a.user.id);
  await b.sendMessage(conv.conversationId, 'one');
  await waitUntil(() => a.received.length === 1);
  const last = a.received[0].seq;
  await a.close();
  await b.sendMessage(conv.conversationId, 'two (sent while switching)');
  const a2 = await ts.client({ protocol: 'lmp' });
  await a2.hello(a.token);
  await a2.sync({ [conv.conversationId]: last });
  assert.deepEqual(
    a2.received.map((m) => m.body),
    ['two (sent while switching)'],
  );
});
