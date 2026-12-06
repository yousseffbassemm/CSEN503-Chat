#!/usr/bin/env node
/**
 * load-test.js — spawn N simulated phones against a running server and verify exactly-once
 * delivery under load (optionally with random abrupt disconnects).
 *
 * Usage: npm run load-test -- --clients 25 --rate 2 --duration 20 [--group] [--chaos]
 *        [--host 127.0.0.1 --port 8080 --tcp-port 9090] [--mix json,lmp,lmp-tcp]
 * Exit code 0 = no loss and no duplicates.
 */
import { runLoad } from './lib/loadgen.js';

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const flag = (n) => args.includes(`--${n}`);

const res = await runLoad({
  host: opt('host', '127.0.0.1'),
  httpPort: Number(opt('port', 8080)),
  tcpPort: Number(opt('tcp-port', 9090)),
  clients: Number(opt('clients', 10)),
  rate: Number(opt('rate', 2)),
  durationMs: Number(opt('duration', 15)) * 1000,
  protocolMix: opt('mix', 'json,lmp,lmp-tcp').split(','),
  topology: flag('group') ? 'group' : 'pairs',
  chaos: flag('chaos') ? { intervalMs: 1000, downMs: 1500 } : undefined,
  prefix: `lt${Date.now().toString(36)}_`,
  log: console.log,
});
console.log(JSON.stringify(res, null, 2));
console.log(
  res.ok ? '✓ PASS — every message delivered exactly once' : '✗ FAIL — see missing/extra/unacked',
);
process.exit(res.ok ? 0 : 1);
