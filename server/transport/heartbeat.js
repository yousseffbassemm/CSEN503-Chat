/**
 * heartbeat.js — detects dead peers and measures per-client RTT.
 *
 * Layer: Transport/Application. Why: TCP alone can take *hours* to notice a peer that vanished
 * without FIN/RST (phone screen locked, walked out of Wi-Fi range → half-open connection).
 * Every interval we (1) send an app-level PING {t0} (works on every protocol/transport, and the
 * PONG gives us RTT), (2) send a WebSocket ping control frame, and (3) terminate connections
 * that have been silent longer than the timeout (≈ 2 missed beats → dead within ~30 s).
 * Unauthenticated sockets that never send HELLO are also closed.
 */

export function startHeartbeat(ctx, sessions) {
  const { heartbeatIntervalMs, heartbeatTimeoutMs, authTimeoutMs } = ctx.config;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const conn of sessions.all()) {
      if (!conn.isOpen) continue;
      if (now - conn.lastFrameAt > heartbeatTimeoutMs) {
        ctx.metrics.inc('heartbeatTimeouts');
        conn.terminate('heartbeat timeout');
        continue;
      }
      if (!conn.user && now - conn.connectedAt > authTimeoutMs) {
        conn.close('authentication timeout');
        continue;
      }
      conn.send('PING', { t0: now }, { ephemeral: true });
      conn.transportPing();
    }
  }, heartbeatIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
