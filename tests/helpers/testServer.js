/**
 * testServer.js — start a real server on random ports with a throw-away database.
 * Integration tests talk to it over real sockets, exactly like phones would.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatServer } from '../../server/app.js';
import { ChatClient } from '../../tools/lib/nodeClient.js';

export async function startTestServer(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csen503-test-'));
  const server = createChatServer({
    httpPort: 0,
    tcpPort: 0,
    udpPort: -1,
    host: '127.0.0.1',
    dbPath: path.join(dir, 'test.db'),
    enableMdns: false,
    quiet: true,
    bcryptRounds: 4,
    consoleMetricsMs: 0,
    resultsDir: path.join(dir, 'results'),
    ...overrides,
  });
  const ports = await server.start();
  const clients = [];

  /** Create a connected (not yet authenticated) client. */
  async function client(opts = {}) {
    const c = new ChatClient({ httpPort: ports.http, tcpPort: ports.tcp, ...opts });
    await c.connect();
    clients.push(c);
    return c;
  }

  /** Create a client and sign in as `username` (registers on first use). */
  async function user(username, opts = {}) {
    const c = await client(opts);
    await c.signIn(username, 'password123');
    return c;
  }

  async function stop() {
    for (const c of clients) c.destroy();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { server, ports, client, user, stop, dir };
}
