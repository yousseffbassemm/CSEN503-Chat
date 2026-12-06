/**
 * Resilience tests — "server gracefully handles closed sockets from one client without
 * disrupting other active connections" + malformed input never crashes anything.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startTestServer } from './helpers/testServer.js';
import { waitUntil } from '../tools/lib/nodeClient.js';
import { ErrorCode } from '../shared/protocol/errors.js';

let ts;
before(async () => {
  ts = await startTestServer();
});
after(async () => {
  await ts.stop();
});

test('abruptly destroying one client does not disturb the others', async () => {
  const a = await ts.user('res_a');
  const b = await ts.user('res_b');
  const c = await ts.user('res_c', { protocol: 'lmp', transport: 'tcp' });
  const group = await a.createGroup('resilience', [b.user.id, c.user.id]);
  const cid = group.conversationId;
  await waitUntil(() => c.byType.has('CONV_UPDATE') && b.byType.has('CONV_UPDATE'));

  const presence = a.waitFor(
    'PRESENCE',
    (f) => f.payload.userId === c.user.id && !f.payload.online,
  );
  c.destroy(); // RST mid-session
  await presence; // others are told c went offline

  for (let i = 0; i < 10; i++) await a.sendMessage(cid, `still here ${i}`);
  await b.sendMessage(cid, 'me too');
  await waitUntil(() => b.received.filter((m) => m.kind === 'text').length === 10);
  await waitUntil(() => a.received.filter((m) => m.kind === 'text').length === 1);
  assert.ok(ts.server.sessions.size >= 2);
});

test('garbage on the TCP port → ERROR + close for that socket only', async () => {
  const a = await ts.user('garb_a');
  const sock = net.connect(ts.ports.tcp, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  const closed = new Promise((r) => sock.once('close', r));
  const chunks = [];
  sock.on('data', (d) => chunks.push(d));
  sock.write('this is definitely not LMP\r\n\r\n');
  await closed;
  const reply = Buffer.concat(chunks);
  assert.equal(reply.readUInt16BE(0), 0x4c4d, 'server answered with an LMP ERROR frame');
  const ping = await a.ping(); // other clients unaffected
  assert.ok(ping.rtt >= 0);
});

test('malformed JSON / wrong types / unknown types get ERROR frames; the connection survives', async () => {
  const a = await ts.user('mal_a');
  const errors = [];
  a.on('ERROR', (f) => errors.push(f.payload));
  a.sendRaw('{ this is not json');
  a.sendRaw(JSON.stringify({ v: 1, type: 'NOPE', id: 77, ts: 1, payload: {} }));
  a.sendRaw(JSON.stringify({ v: 2, type: 'PING', id: 78, ts: 1, payload: { t0: 1 } }));
  a.sendRaw(
    JSON.stringify({ v: 1, type: 'SEND', id: 79, ts: 1, payload: { conversationId: 'x' } }),
  );
  a.sendRaw(
    JSON.stringify({
      v: 1,
      type: 'ACK',
      id: 80,
      ts: 1,
      payload: {
        clientMsgId: 'x',
        serverMsgId: 1,
        conversationId: 1,
        seq: 1,
        serverTs: 1,
        duplicate: false,
      },
    }),
  );
  a.sendRaw(Buffer.from([1, 2, 3])); // binary frame on a JSON connection
  await waitUntil(() => errors.length === 6);
  assert.deepEqual(
    errors.map((e) => e.code),
    [
      ErrorCode.BAD_FRAME,
      ErrorCode.UNKNOWN_TYPE,
      ErrorCode.UNSUPPORTED_VERSION,
      ErrorCode.VALIDATION,
      ErrorCode.WRONG_DIRECTION,
      ErrorCode.BAD_FRAME,
    ],
  );
  assert.equal(errors[1].refId, 77, 'ERROR references the offending frame id');
  const { rtt } = await a.ping();
  assert.ok(rtt >= 0, 'connection still usable');
});

test('a corrupted LMP frame over WebSocket gets BAD_CRC and the socket stays open', async () => {
  const a = await ts.user('crc_a', { protocol: 'lmp' });
  const err = a.waitFor('ERROR');
  const frame = Buffer.from(a.codec.encode({ type: 'PING', id: 5, payload: { t0: 1 } }));
  frame[frame.length - 6] ^= 0xff;
  a.sendRaw(frame);
  assert.equal((await err).payload.code, ErrorCode.BAD_CRC);
  assert.ok((await a.ping()).rtt >= 0);
});

test('frames before authentication are refused (NOT_AUTHENTICATED)', async () => {
  const c = await ts.client();
  const err = c.waitFor('ERROR');
  c.send('SEND', { clientMsgId: '12345678', conversationId: 1, body: 'x', clientTs: 1 });
  assert.equal((await err).payload.code, ErrorCode.NOT_AUTHENTICATED);
});

test('heartbeat: a silent half-open client is terminated by the server', async () => {
  const hb = await startTestServer({ heartbeatIntervalMs: 50, heartbeatTimeoutMs: 150 });
  try {
    const c = await hb.user('silent');
    c.removeAllListeners('PING');
    c.onFrame = () => {}; // stop answering anything (simulates a frozen phone)
    if (c.ws) c.ws.pong = () => {};
    await waitUntil(() => hb.server.sessions.size === 0, 3000);
    assert.ok(hb.server.metrics.counters.heartbeatTimeouts >= 1);
  } finally {
    await hb.stop();
  }
});

test('graceful shutdown sends BYE to every client', async () => {
  const s = await startTestServer();
  const c = await s.user('byebye');
  const bye = c.waitFor('BYE');
  const stopping = s.server.stop(); // stop the server first, while the client is still connected
  assert.match((await bye).payload.reason, /shutting down/);
  await stopping;
  await s.stop();
});
