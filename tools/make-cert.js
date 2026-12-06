#!/usr/bin/env node
/**
 * make-cert.js — create a self-signed TLS certificate for HTTPS mode (npm run cert).
 *
 * The certificate's Subject Alternative Names include localhost, the mDNS name and every LAN
 * IPv4 of this laptop, so phones can open https://<laptop-ip>:8080 (after accepting the
 * self-signed warning once). Then start with: HTTPS=1 npm start
 * Requires the `openssl` command (preinstalled on macOS/Linux; Git for Windows ships one).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, loadConfig } from '../server/config.js';
import { lanAddresses } from '../server/discovery.js';

const dir = path.join(ROOT_DIR, 'certs');
fs.mkdirSync(dir, { recursive: true });
const { mdnsName } = loadConfig();
const san = [
  'DNS:localhost',
  `DNS:${mdnsName}.local`,
  'IP:127.0.0.1',
  ...lanAddresses().map((a) => `IP:${a.address}`),
].join(',');
try {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '365',
      '-keyout',
      path.join(dir, 'server.key'),
      '-out',
      path.join(dir, 'server.crt'),
      '-subj',
      '/CN=CSEN503 Chat (self-signed)',
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'ignore' },
  );
} catch (err) {
  console.error(
    `openssl failed (${err.message}). Install OpenSSL or provide HTTPS_CERT/HTTPS_KEY.`,
  );
  process.exit(1);
}
console.log(`Created certs/server.crt and certs/server.key for ${san}`);
console.log('Start the server with:  HTTPS=1 npm start');
