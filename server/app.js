/**
 * app.js — builds one complete server instance (DB, metrics, sessions, router, HTTP+WS, TCP).
 *
 * Layer: composition root. Kept separate from index.js so tests and benchmarks can start a
 * real server on random ports with a temporary database, and stop it cleanly.
 */

import { loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { Metrics } from './metrics/metrics.js';
import { SessionManager } from './core/sessionManager.js';
import { createMessageStore } from './core/messageStore.js';
import { DedupCache } from './core/dedup.js';
import { createRouter } from './core/router.js';
import { createAuth } from './features/auth.js';
import { createGroupHandlers } from './features/groups.js';
import { createHttpServer } from './transport/httpServer.js';
import { attachWebSocketServer } from './transport/wsServer.js';
import { startTcpServer } from './transport/tcpServer.js';
import { startUdpEchoServer } from './transport/udpServer.js';
import { startHeartbeat } from './transport/heartbeat.js';
import { lanAddresses } from './discovery.js';

/** Minimal leveled logger (quiet in tests, DEBUG=1 for verbose). */
function createLogger(quiet) {
  const ts = () => new Date().toISOString().slice(11, 23);
  return {
    info: (...a) => !quiet && console.log(ts(), ...a),
    debug: (...a) => process.env.DEBUG === '1' && console.log(ts(), ...a),
    error: (...a) => console.error(ts(), ...a),
  };
}

/**
 * Create (but do not start) a chat server.
 * @param {Partial<ReturnType<typeof loadConfig>>} [overrides]
 */
export function createChatServer(overrides = {}) {
  const config = loadConfig(overrides);
  const log = createLogger(config.quiet);
  const db = openDatabase(config.dbPath);
  const metrics = new Metrics();
  const sessions = new SessionManager(metrics);
  const store = createMessageStore(db);
  const auth = createAuth({ db, config, metrics });
  const dedup = new DedupCache();

  /** Shared service bag passed to every module (explicit dependencies, no globals). */
  const svc = { config, log, db, dbDriver: db.driver, metrics, sessions, store, auth, dedup };
  const router = createRouter(svc);
  router.use(auth.handlers(svc));
  router.use(createGroupHandlers(svc, router));
  svc.router = router;

  const ports = { http: null, tcp: null, udp: null };
  svc.info = () => {
    const ips = lanAddresses();
    return {
      name: 'CSEN 503 Real-Time Messaging',
      ports,
      scheme: httpServer.scheme,
      lanUrls: ips.map((a) => `${httpServer.scheme}://${a.address}:${ports.http}`),
      mdnsUrl: config.enableMdns
        ? `${httpServer.scheme}://${config.mdnsName}.local:${ports.http}`
        : null,
      protocols: [
        {
          key: 'json',
          name: 'JSON-WS',
          transport: 'WebSocket text frames',
          subprotocol: 'json.v1',
        },
        {
          key: 'lmp',
          name: 'LMP',
          transport: 'WebSocket binary frames + raw TCP',
          subprotocol: 'lmp.v1',
        },
      ],
      db: db.driver,
    };
  };

  /** Called by every transport for each accepted socket. */
  svc.acceptConnection = (conn) => {
    sessions.add(conn);
    conn.onFrame = router.handle;
    conn.onClose = router.onConnectionClosed;
    log.debug(`[conn ${conn.id}] accepted ${conn.protocolKey} from ${conn.remoteAddress}`);
  };

  const httpServer = createHttpServer(svc);
  const wss = attachWebSocketServer(httpServer, svc);
  let tcpServer = null;
  let udpServer = null;
  let stopHeartbeat = () => {};
  let consoleTimer = null;

  async function start() {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.httpPort, config.host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
    ports.http = httpServer.address().port;
    tcpServer = await startTcpServer(svc);
    ports.tcp = tcpServer.address().port;
    if (config.udpPort !== -1) {
      udpServer = await startUdpEchoServer(svc);
      ports.udp = udpServer.address().port;
    }
    stopHeartbeat = startHeartbeat(svc, sessions);
    if (config.consoleMetricsMs > 0 && !config.quiet) {
      consoleTimer = setInterval(() => {
        if (sessions.size > 0 || metrics.counters.framesIn > 0) log.info(metrics.oneLine(sessions));
      }, config.consoleMetricsMs);
      consoleTimer.unref();
    }
    return ports;
  }

  /** Graceful shutdown: BYE to everyone, close listeners, close the DB. Idempotent. */
  let stopping = null;
  function stop() {
    stopping ??= doStop();
    return stopping;
  }
  async function doStop() {
    stopHeartbeat();
    if (consoleTimer) clearInterval(consoleTimer);
    for (const c of sessions.all()) c.close('server shutting down');
    await new Promise((r) => setTimeout(r, 50)); // let BYE frames flush
    for (const c of sessions.all()) c.terminate('server shutdown');
    wss.close();
    await Promise.all([
      new Promise((r) => httpServer.close(() => r())),
      tcpServer ? new Promise((r) => tcpServer.close(() => r())) : null,
      udpServer ? new Promise((r) => udpServer.close(() => r())) : null,
    ]);
    httpServer.closeAllConnections?.();
    db.close();
  }

  return {
    start,
    stop,
    config,
    svc,
    ports,
    metrics,
    sessions,
    store,
    auth,
    db,
    scheme: httpServer.scheme,
  };
}
