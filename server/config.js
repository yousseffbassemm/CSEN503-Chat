/**
 * config.js — every tunable (ports, limits, timeouts) in one place, overridable by env vars.
 *
 * Layer: cross-cutting. Why: the demo laptop may have port 8080 taken or need a different DB;
 * tests start the server on random ports with a temp DB. Nothing else reads process.env.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../shared/protocol/schema.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

/**
 * Build the configuration. Explicit overrides (used by tests/benchmarks) beat env vars,
 * which beat defaults.
 * @param {Partial<ReturnType<typeof defaults>>} [overrides]
 */
export function loadConfig(overrides = {}) {
  return { ...defaults(), ...overrides };
}

function defaults() {
  const env = process.env;
  return {
    /** 0.0.0.0 = listen on every interface so phones on the Wi-Fi can reach us. */
    host: env.HOST || '0.0.0.0',
    /** HTTP + WebSocket port (phones, dashboard). */
    httpPort: int(env.PORT, 8080),
    /** Raw TCP port for the LMP binary protocol (CLI / native clients). */
    tcpPort: int(env.TCP_PORT, 9090),
    /** UDP echo port used only by the UDP-vs-TCP benchmark (0 disables). */
    udpPort: int(env.UDP_PORT, 9091),
    /** SQLite database file. */
    dbPath: env.DB_PATH || path.join(ROOT_DIR, 'data', 'chat.db'),
    /** mDNS host name → http://csen503-chat.local:PORT */
    mdnsName: env.MDNS_NAME || 'csen503-chat',
    enableMdns: env.MDNS !== '0',

    /** App-level heartbeat: server PINGs every client this often… */
    heartbeatIntervalMs: int(env.HEARTBEAT_MS, 15000),
    /** …and declares it dead after this long without any frame (≈ 2 missed beats). */
    heartbeatTimeoutMs: int(env.HEARTBEAT_TIMEOUT_MS, 35000),
    /** A connection must authenticate (HELLO) within this time or it is closed. */
    authTimeoutMs: int(env.AUTH_TIMEOUT_MS, 30000),

    /** Backpressure: above the soft limit we skip ephemeral frames (typing); above the hard limit the slow client is disconnected (it will re-sync on reconnect). */
    sendBufferSoftLimit: int(env.SEND_SOFT_LIMIT, 1 * 1024 * 1024),
    sendBufferHardLimit: int(env.SEND_HARD_LIMIT, 8 * 1024 * 1024),

    maxFramePayload: LIMITS.maxFramePayload,
    syncPageSize: LIMITS.syncPageSize,
    /** Messages sent for a conversation the device has never seen (newest page). */
    initialHistoryPage: int(env.INITIAL_HISTORY, 50),

    bcryptRounds: int(env.BCRYPT_ROUNDS, 10),
    sessionTtlMs: int(env.SESSION_TTL_DAYS, 30) * 24 * 3600 * 1000,

    /** Periodic one-line metrics summary in the console (0 disables). */
    consoleMetricsMs: int(env.CONSOLE_METRICS_MS, 10000),
    /** Where diagnostics uploads and benchmark results are written. */
    resultsDir: env.RESULTS_DIR || path.join(ROOT_DIR, 'docs', 'results'),
    /** Optional HTTPS (secure context → Web Crypto, service workers). Create with `npm run cert`. */
    httpsCert:
      env.HTTPS_CERT || (env.HTTPS === '1' ? path.join(ROOT_DIR, 'certs', 'server.crt') : ''),
    httpsKey:
      env.HTTPS_KEY || (env.HTTPS === '1' ? path.join(ROOT_DIR, 'certs', 'server.key') : ''),
    /** Silence startup banner/logs (tests). */
    quiet: env.QUIET === '1',
  };
}
