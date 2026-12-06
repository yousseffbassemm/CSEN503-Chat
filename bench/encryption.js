/**
 * Benchmark 4 — Encrypted vs unencrypted (the additional-feature comparison).
 *  (a) CPU cost of secretbox encrypt/decrypt per message at several sizes (µs)
 *  (b) size overhead on the wire (Poly1305 tag + 24-byte nonce, + base64 in JSON)
 *  (c) one-time key derivation cost (PBKDF2-SHA512, 20 000 iterations)
 *  (d) end-to-end latency with encryption done on the sender and decryption on the recipient
 * Uses the exact browser module (client/js/crypto.js) with the same TweetNaCl build.
 */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import nacl from 'tweetnacl';
import * as J from '../shared/protocol/jsonCodec.js';
import * as B from '../shared/protocol/binaryCodec.js';
import { ChatClient } from '../tools/lib/nodeClient.js';
import { startServerProcess } from './lib/serverProc.js';
import { summarize, round } from './lib/stats.js';
import { writeResult, writeFigure } from './lib/output.js';
import { barChart } from './lib/svg.js';

globalThis.nacl = nacl;
const E2E = await import('../client/js/crypto.js');

const SIZES = [16, 64, 256, 1024, 4096];
const N = Number(process.env.BENCH_N ?? 500);

export async function run() {
  console.log('[encryption] CPU, size and latency: encrypted vs plaintext');
  const salt = crypto.randomBytes(16).toString('base64');
  const kdf = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    E2E.deriveKey('correct horse battery staple', salt);
    kdf.push(performance.now() - t);
  }
  const key = E2E.deriveKey('correct horse battery staple', salt);

  const cpuRows = [];
  for (const size of SIZES) {
    const text = 'a'.repeat(size);
    const iters = size >= 1024 ? 5000 : 20000;
    for (let i = 0; i < 500; i++)
      E2E.decryptText(...Object.values(E2E.encryptText(text, key)), key);
    let t = performance.now();
    let box;
    for (let i = 0; i < iters; i++) box = E2E.encryptText(text, key);
    const encUs = ((performance.now() - t) * 1000) / iters;
    t = performance.now();
    for (let i = 0; i < iters; i++) E2E.decryptText(box.ciphertext, box.nonce, key);
    const decUs = ((performance.now() - t) * 1000) / iters;
    const now = Date.now();
    const base = { clientMsgId: randomUUID(), conversationId: 1, clientTs: now };
    const plainSend = { type: 'SEND', id: 1, ts: now, payload: { ...base, body: text } };
    const encSend = { type: 'SEND', id: 1, ts: now, payload: { ...base, ...box } };
    cpuRows.push({
      bodyBytes: size,
      encryptUs: round(encUs, 2),
      decryptUs: round(decUs, 2),
      jsonPlainBytes: Buffer.byteLength(J.encode(plainSend)),
      jsonEncryptedBytes: Buffer.byteLength(J.encode(encSend)),
      lmpPlainBytes: B.encode(plainSend).length,
      lmpEncryptedBytes: B.encode(encSend).length,
    });
  }
  for (const r of cpuRows) {
    r.jsonOverheadPct = round((r.jsonEncryptedBytes / r.jsonPlainBytes - 1) * 100, 1);
    r.lmpOverheadPct = round((r.lmpEncryptedBytes / r.lmpPlainBytes - 1) * 100, 1);
    console.log(
      `  ${String(r.bodyBytes).padStart(4)} B: encrypt ${r.encryptUs} µs, decrypt ${r.decryptUs} µs | SEND size JSON ${r.jsonPlainBytes}→${r.jsonEncryptedBytes} B (+${r.jsonOverheadPct}%), LMP ${r.lmpPlainBytes}→${r.lmpEncryptedBytes} B (+${r.lmpOverheadPct}%)`,
    );
  }

  // end-to-end latency, 64-byte messages, encrypted vs not, on LMP and JSON
  const srv = await startServerProcess();
  const latency = [];
  try {
    for (const protocol of ['json', 'lmp']) {
      for (const encrypted of [false, true]) {
        const a = new ChatClient({ httpPort: srv.ports.http, protocol });
        const b = new ChatClient({ httpPort: srv.ports.http, protocol });
        await a.connect();
        await b.connect();
        const tag = `${protocol}${encrypted ? 'e' : 'p'}`;
        await a.signIn(`enc_a_${tag}`, 'benchpass');
        await b.signIn(`enc_b_${tag}`, 'benchpass');
        const conv = await a.openDirect(b.user.id);
        const samples = [];
        const text = 'x'.repeat(64);
        for (let i = 0; i < N + 20; i++) {
          const clientMsgId = randomUUID();
          const got = b.waitFor('DELIVER', (f) => f.payload.message.clientMsgId === clientMsgId);
          const t0 = performance.now();
          a.sendMessage(conv.conversationId, encrypted ? E2E.encryptText(text, key) : text, {
            clientMsgId,
          }).catch(() => {});
          const f = await got;
          const m = f.payload.message;
          const plain = encrypted ? E2E.decryptText(m.ciphertext, m.nonce, key) : m.body;
          const dt = performance.now() - t0;
          if (plain !== text) throw new Error('decryption mismatch');
          if (i >= 20) samples.push(dt);
        }
        await a.close();
        await b.close();
        const s = summarize(samples);
        latency.push({ protocol: protocol === 'json' ? 'JSON-WS' : 'LMP', encrypted, ...s });
        console.log(
          `  e2e ${protocol.padEnd(4)} ${encrypted ? 'encrypted' : 'plaintext'}: avg ${s.avg} ms p50 ${s.p50} p95 ${s.p95} p99 ${s.p99}`,
        );
      }
    }
  } finally {
    await srv.stop();
  }

  writeResult(
    'encryption',
    {
      description:
        'Encrypted (XSalsa20-Poly1305, TweetNaCl) vs plaintext; Node on the laptop — phones are typically 3-10x slower for CPU-bound parts',
      keyDerivationMs: summarize(kdf),
      pbkdf2Iterations: E2E.ITERATIONS,
      perMessage: cpuRows,
      latency,
    },
    cpuRows,
  );
  writeFigure(
    'encryption-size',
    barChart({
      title: 'SEND frame size: plaintext vs encrypted',
      yLabel: 'bytes on the wire',
      categories: cpuRows.map((r) => `${r.bodyBytes} B`),
      xLabel: 'message body size',
      series: [
        { name: 'JSON plain', values: cpuRows.map((r) => r.jsonPlainBytes) },
        { name: 'JSON encrypted', values: cpuRows.map((r) => r.jsonEncryptedBytes) },
        { name: 'LMP plain', values: cpuRows.map((r) => r.lmpPlainBytes) },
        { name: 'LMP encrypted', values: cpuRows.map((r) => r.lmpEncryptedBytes) },
      ],
    }),
  );
  writeFigure(
    'encryption-latency',
    barChart({
      title: `End-to-end latency, 64-byte messages, plaintext vs encrypted (${N} msgs)`,
      yLabel: 'milliseconds',
      categories: ['avg', 'p50', 'p95', 'p99'],
      series: latency.map((l) => ({
        name: `${l.protocol} ${l.encrypted ? 'encrypted' : 'plain'}`,
        values: [l.avg, l.p50, l.p95, l.p99],
      })),
    }),
  );
  return { cpuRows, latency, kdf: summarize(kdf) };
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
