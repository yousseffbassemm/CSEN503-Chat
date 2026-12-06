/**
 * HTTPS mode (stretch): with a certificate configured, the page, the API and the WebSocket
 * endpoint are served over TLS (wss://). Skipped when `openssl` is not available.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import WebSocket from 'ws';
import { startTestServer } from './helpers/testServer.js';
import * as J from '../shared/protocol/jsonCodec.js';

let hasOpenssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpenssl = false;
}

test(
  'HTTPS + WSS when a certificate is configured',
  { skip: !hasOpenssl && 'openssl not installed' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csen503-tls-'));
    const cert = path.join(dir, 'c.crt');
    const key = path.join(dir, 'c.key');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-keyout',
        key,
        '-out',
        cert,
        '-subj',
        '/CN=localhost',
      ],
      { stdio: 'ignore' },
    );
    const ts = await startTestServer({ httpsCert: cert, httpsKey: key });
    try {
      assert.equal(ts.server.scheme, 'https');
      const info = await new Promise((resolve, reject) => {
        https
          .get(
            `https://127.0.0.1:${ts.ports.http}/api/info`,
            { rejectUnauthorized: false },
            (res) => {
              let body = '';
              res.on('data', (d) => (body += d));
              res.on('end', () => resolve(JSON.parse(body)));
            },
          )
          .on('error', reject);
      });
      assert.equal(info.scheme, 'https');
      const ws = new WebSocket(`wss://127.0.0.1:${ts.ports.http}/ws`, ['json.v1'], {
        rejectUnauthorized: false,
      });
      await new Promise((r, j) => ws.once('open', r).once('error', j));
      const pong = new Promise((r) => ws.once('message', (d) => r(J.decode(d.toString()))));
      ws.send(J.encode({ type: 'PING', id: 1, payload: { t0: 42 } }));
      assert.equal((await pong).type, 'PONG');
      ws.close();
    } finally {
      await ts.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
