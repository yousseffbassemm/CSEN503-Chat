# CSEN 503 — Real-Time Client-Server Messaging System

A real-time chat system for a local network: one laptop runs the server, every team member's
phone is a client through a mobile web app. Two application-layer protocols (**JSON-WS** and
the custom binary **LMP**), offline sync with no loss and no duplicates, user accounts with
persistent history, group chat, end-to-end encryption, a live metrics dashboard and benchmarks.

- **Design document (3-page PDF):** [`docs/REPORT.pdf`](docs/REPORT.pdf) (source [`docs/REPORT.md`](docs/REPORT.md))
- **Protocol specification:** [`docs/PROTOCOLS.md`](docs/PROTOCOLS.md) · **Design decisions:** [`docs/DECISIONS.md`](docs/DECISIONS.md)
- **Demo run sheet:** [`docs/DEMO.md`](docs/DEMO.md) · **Oral-defense guide:** [`docs/DEFENSE.md`](docs/DEFENSE.md) · **Team & ownership:** [`docs/TEAM.md`](docs/TEAM.md)

## Quick start

```bash
npm install          # Node.js ≥ 22.5 (tested on 22, 24, 26)
npm run seed         # optional: demo accounts alice/bob/carol/dave, password demo1234
npm start            # prints the phone URL + a QR code + the dashboard URL
```

1. Connect the laptop and all phones to the **same Wi-Fi** (or the laptop to a phone hotspot).
2. Scan the QR code in the terminal with each phone's camera (or open `http://<laptop-ip>:8080`).
3. Register / log in on each phone and chat. Open `http://<laptop-ip>:8080/dashboard` on the laptop.
4. Optional terminal client over raw TCP: `npm run cli -- --host <laptop-ip> --user alice --pass demo1234`.

| Command | What it does |
|---|---|
| `npm start` / `npm run dev` | start the server (dev = restart on file change) |
| `npm test` | 87 unit + integration tests (real server, real sockets) |
| `npm run test:ui` | browser end-to-end test: two phones in headless Chrome |
| `npm run bench` | all benchmarks → `docs/results/*.json,csv` + `docs/figures/*.svg` |
| `npm run load-test -- --clients 25 --chaos` | simulated phones with random disconnects; checks exactly-once |
| `npm run soak -- --minutes 10` | long stability run with chaos |
| `npm run report` | build `docs/REPORT.pdf` and verify it is ≤ 3 pages |
| `npm run seed` / `npm run reset-db` | create demo accounts / wipe the database |
| `npm run lint` | ESLint + Prettier check |
| `npm run cert` then `HTTPS=1 npm start` | optional HTTPS/WSS mode with a self-signed certificate |

Configuration (env vars): `PORT` (8080), `TCP_PORT` (9090), `UDP_PORT` (9091), `DB_PATH`
(`data/chat.db`), `MDNS=0` to disable mDNS, `HEARTBEAT_MS`, … — see `server/config.js`.

## Architecture

```mermaid
flowchart LR
  subgraph Phones["Phones (mobile web app)"]
    P1["Phone A<br/>JSON-WS"]
    P2["Phone B<br/>LMP over WebSocket"]
  end
  CLI["CLI client<br/>LMP over raw TCP"]
  subgraph Server["Laptop: Node.js server"]
    WS["wsServer.js<br/>:8080 /ws"]
    TCP["tcpServer.js + framer.js<br/>:9090"]
    CODEC["protocols/<br/>JSON-WS · LMP codecs"]
    ROUTER["core/router.js<br/>protocol-agnostic"]
    SESS["sessionManager.js"]
    STORE["messageStore.js"]
    DB[("SQLite (WAL)")]
    MET["metrics + dashboard (SSE)"]
  end
  P1 -- "text frames" --> WS
  P2 -- "binary frames" --> WS
  CLI -- "byte stream" --> TCP
  WS --> CODEC
  TCP --> CODEC
  CODEC --> ROUTER
  ROUTER --> SESS
  ROUTER --> STORE --> DB
  ROUTER --> MET
```

Message flow: phone → `SEND{clientMsgId}` → server stores it (new `seq`) → `ACK` to the sender →
`DELIVER` to every member device; offline devices get it from `SYNC_REQUEST{lastSeq}` when they
reconnect. Full details and sequence diagrams: [`docs/PROTOCOLS.md`](docs/PROTOCOLS.md).

## Grading checklist → implementation

| Requirement (spec) | Where | Verified by |
|---|---|---|
| All clients connect (network/link) | `server/discovery.js` (LAN IPs, QR, mDNS, firewall hints), bind `0.0.0.0` | live demo, `server/index.js` banner |
| Multiple simultaneous connections | `server/core/sessionManager.js`, `transport/*` | `tests/reliability.test.js` (10 clients), scalability bench (100) |
| Bi-directional exchange | `core/router.js` `SEND`→`deliver()` | `tests/interop.test.js`, `tests/e2e/ui.e2e.js` |
| Instant sync on reconnect | `router.js` `SYNC_REQUEST`; `client/js/sync.js`, `connection.js` (online/visibility triggers) | offline-sync tests (node + browser) |
| No message loss | client `outbox.js` (IndexedDB, retransmit), write-ahead in `messageStore.appendMessage` | load test 10×200, chaos load runs, soak |
| No duplication | `UNIQUE(sender_id, client_msg_id)`, `dedup.js`, client seq/serverMsgId dedup | dedup test (5× same id), chaos runs |
| Correct encapsulation | `shared/protocol/schema.js` strict validation, `ERROR` frames | `tests/codecs.test.js`, `tests/resilience.test.js` |
| Clean UI, distinct chat logs | `client/` (list → chat, ticks, unread, typing, presence, dark mode) | `tests/e2e/ui.e2e.js` |
| Documented, modular code | module headers, JSDoc, `docs/` | `npm run lint` |
| Real-time server metrics | `server/metrics/*`, `/dashboard`, `/api/metrics`, console summary | `tests/metrics.test.js` |
| Graceful closed sockets | `transport/connection.js`, heartbeat, process handlers | `tests/resilience.test.js` |
| ≥ 2 application protocols (×3) | JSON-WS `jsonCodec.js`, LMP `binaryCodec.js` + `tlv.js` + `crc32.js` | codec + framer + interop tests |
| Registration + persistent DB (×3) | `features/auth.js`, `db/schema.sql`, history paging | `tests/auth.test.js`, `tests/db.test.js` |
| Group chat (×3) | `features/groups.js`, group UI | `tests/groups.test.js` |
| Symmetric E2E encryption (×3) | `client/js/crypto.js` (secretbox + PBKDF2) | `tests/crypto.test.js`, browser test |
| UDP vs TCP comparison (×3, advanced) | `bench/udp-vs-tcp.js` | `docs/results/udp-vs-tcp.json` |
| ≥ 3 performance metrics | latency, protocol comparison, scalability, encrypted vs plain, near/far, UDP vs TCP | `docs/results/`, `docs/REPORT.pdf` §6 |

## Directory structure

```
server/            Node.js server
  index.js         entry: banner, QR, mDNS, graceful shutdown      app.js  wires all modules
  config.js        ports/limits/timeouts (env)                      discovery.js  LAN IP, QR, mDNS
  transport/       connection.js (per-socket), wsServer, tcpServer, httpServer, heartbeat, udpServer
  protocols/       index.js (negotiation), jsonProtocol, binaryProtocol, framer (TCP reassembly)
  core/            router.js, sessionManager.js, messageStore.js, dedup.js
  features/        auth.js, groups.js
  metrics/         metrics.js (counters, rates, histograms), dashboard.js (REST + SSE)
  db/              schema.sql, migrate.js, database.js (better-sqlite3 → node:sqlite fallback)
shared/protocol/   schema, JSON-WS codec, LMP codec, TLV, CRC-32 — used by server AND browser
client/            mobile web app (vanilla JS, no build): js/{main,ui,state,connection,outbox,sync,storage,crypto,diagnostics}.js
dashboard/         live metrics page
tools/             cli-client.js, seed.js, reset-db.js, load-test.js, soak.js, lib/{nodeClient,loadgen}.js
bench/             benchmarks + lib (stats, SVG charts, server process)
tests/             node:test suites (+ e2e/ browser test)
docs/              REPORT, PROTOCOLS, DECISIONS, DEMO, DEFENSE, TEAM, results/, figures/
scripts/           build-report.js (PDF + page check), gen-protocol-docs.js
```

## Team

| Member | GitHub | Owns |
|---|---|---|
| Mahmoud Seyam | `@mahmoud-seyam` | Networking / server core (transport, sessions, router, discovery) |
| Hazem Sherif | `@haz665` | Protocols (schema, JSON-WS, LMP, TLV, CRC, framer, CLI) |
| Youssef Bassem | `@yousseffbassemm` | Client UI + reliability/sync (web app, outbox, sync, message store) |
| Karim Salah | `@karimsalahguc` | Features (DB, auth, groups, encryption) + metrics, dashboard, benchmarks |

Per-member reading lists: [`docs/TEAM.md`](docs/TEAM.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Phone cannot open the page | Same Wi-Fi? Use the IP printed by `npm start`, not `localhost`. Allow Node through the firewall (macOS: System Settings → Network → Firewall → allow "node"; Windows: allow on *Private* networks, profile = Private). |
| Works for the laptop but not phones (campus Wi-Fi) | The network uses **client/AP isolation**. Turn on a phone **hotspot**, connect the laptop and the other phones to it, restart `npm start` (new IP/QR). |
| `csen503-chat.local` does not resolve | mDNS is unsupported on some Android browsers — use the IP/QR instead. |
| `Port 8080 is already in use` | `PORT=8081 TCP_PORT=9092 npm start` |
| `better-sqlite3` fails to build | Nothing to do: the server falls back to Node's built-in `node:sqlite` (banner shows the driver). |
| "Session expired" after `reset-db` | Expected: log in again (old tokens no longer exist). |
| Encrypted chat shows 🔒 "Cannot decrypt" | Members typed different passphrases — compare the Key ID in the chat info sheet. |
| Phone shows "Reconnecting…" after the screen was locked | It reconnects automatically within a second of unlocking; queued messages are sent then. |
