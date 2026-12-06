/**
 * Framer tests: TCP is a byte stream — frames can arrive split at ANY byte or glued together.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LmpFramer } from '../server/protocols/framer.js';
import * as B from '../shared/protocol/binaryCodec.js';
import { ErrorCode } from '../shared/protocol/errors.js';

function makeFrames(n) {
  const frames = [];
  for (let i = 0; i < n; i++) {
    const body = 'm'.repeat(1 + ((i * 37) % 900)) + i; // varied sizes
    frames.push(
      Buffer.from(
        B.encode({
          type: 'SEND',
          id: i + 1,
          payload: {
            clientMsgId: `msg-${String(i).padStart(6, '0')}`,
            conversationId: 1,
            body,
            clientTs: i,
          },
        }),
      ),
    );
  }
  return frames;
}

/** Deterministic PRNG so failures are reproducible. */
function rng(seed) {
  return () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

test('reassembles frames split into random-sized chunks (1 byte … 3 frames)', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rand = rng(seed);
    const frames = makeFrames(60);
    const stream = Buffer.concat(frames);
    const framer = new LmpFramer();
    const out = [];
    let pos = 0;
    while (pos < stream.length) {
      const size = Math.max(1, Math.floor(rand() * 3000) * (rand() < 0.2 ? 0.001 : 1));
      out.push(...framer.push(stream.subarray(pos, pos + size)));
      pos += size;
    }
    assert.equal(out.length, frames.length, `seed ${seed}`);
    out.forEach((f, i) => {
      assert.ok(f.equals(frames[i]));
      assert.equal(B.decode(f).payload.clientMsgId, `msg-${String(i).padStart(6, '0')}`);
    });
  }
});

test('byte-by-byte delivery works', () => {
  const frames = makeFrames(5);
  const stream = Buffer.concat(frames);
  const framer = new LmpFramer();
  const out = [];
  for (let i = 0; i < stream.length; i++) out.push(...framer.push(stream.subarray(i, i + 1)));
  assert.equal(out.length, 5);
});

test('many frames coalesced into one chunk are all emitted', () => {
  const frames = makeFrames(100);
  const out = new LmpFramer().push(Buffer.concat(frames));
  assert.equal(out.length, 100);
});

test('garbage stream fails fast with BAD_MAGIC (fatal) without waiting for more data', () => {
  const framer = new LmpFramer();
  assert.throws(
    () => framer.push(Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n')),
    (e) => e.code === ErrorCode.BAD_MAGIC && e.fatal,
  );
});

test('absurd length in header is rejected before buffering it (TOO_LARGE, fatal)', () => {
  const f = Buffer.from(B.encode({ type: 'PING', id: 1, payload: { t0: 1 } }));
  f.writeUInt32BE(0xfffffff0, 18);
  assert.throws(
    () => new LmpFramer().push(f.subarray(0, 22)),
    (e) => e.code === ErrorCode.TOO_LARGE && e.fatal,
  );
});
