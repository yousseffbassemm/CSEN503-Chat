/**
 * serverProc.js — run the real server (`node server/index.js`) as a child process for
 * benchmarks, so its CPU/memory are measured separately from the load-generating clients.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './output.js';

/** Ask the OS for a free TCP port. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export async function startServerProcess(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csen503-bench-'));
  const ports = { http: await freePort(), tcp: await freePort(), udp: await freePort() };
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(ports.http),
      TCP_PORT: String(ports.tcp),
      UDP_PORT: String(ports.udp),
      HOST: '127.0.0.1',
      DB_PATH: path.join(dir, 'bench.db'),
      MDNS: '0',
      QUIET: '1',
      CONSOLE_METRICS_MS: '0',
      BCRYPT_ROUNDS: '4',
      RESULTS_DIR: path.join(dir, 'results'),
      ...extraEnv,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const base = `http://127.0.0.1:${ports.http}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    ports,
    metrics: () => fetch(`${base}/api/metrics`).then((r) => r.json()),
    async stop() {
      child.kill('SIGINT');
      await new Promise((r) => {
        child.once('exit', r);
        setTimeout(r, 3000);
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
