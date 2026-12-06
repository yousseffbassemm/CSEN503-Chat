/**
 * httpServer.js — HTTP server: static web client, dashboard page, shared protocol modules
 * and the REST/SSE monitoring API. The WebSocket endpoint (/ws) is attached to the same
 * server, so phones need exactly one URL/port.
 *
 * Layer: Application (HTTP, optionally over TLS) over Transport (TCP).
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import express from 'express';
import { ROOT_DIR } from '../config.js';
import { createDashboardRouter } from '../metrics/dashboard.js';

/**
 * @param {object} svc shared services
 * @returns {http.Server}
 */
export function createHttpServer(svc) {
  const app = express();
  app.disable('x-powered-by');

  // Revalidate on every load (ETag) so phones always pick up the latest client code.
  const statics = { etag: true, maxAge: 0, index: 'index.html' };
  app.use('/shared', express.static(path.join(ROOT_DIR, 'shared'), statics));
  app.use('/dashboard', express.static(path.join(ROOT_DIR, 'dashboard'), statics));
  app.use('/api', createDashboardRouter(svc));
  app.use('/', express.static(path.join(ROOT_DIR, 'client'), statics));

  // Malformed JSON bodies etc. → 400, never a crash.
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  // HTTPS when a certificate is configured (npm run cert + HTTPS=1); plain HTTP otherwise.
  const { httpsCert, httpsKey } = svc.config;
  const server =
    httpsCert && httpsKey
      ? https.createServer(
          { cert: fs.readFileSync(httpsCert), key: fs.readFileSync(httpsKey) },
          app,
        )
      : http.createServer(app);
  server.scheme = httpsCert && httpsKey ? 'https' : 'http';
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  return server;
}
