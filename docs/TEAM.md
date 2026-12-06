# Team, Module Ownership and Reading Lists

Ownership decides who commits
which files (see the commit plan) and who answers first in the oral defense — but **every member
must be able to explain every part in one minute**, so read the "everyone" list too.

| Member | GitHub | Module |
|---|---|---|
| Mahmoud Seyam | `@mahmoud-seyam` | Networking / server core |
| Hazem Sherif | `@haz665` | Application-layer protocols |
| Youssef Bassem | `@yousseffbassemm` | Client UI + reliability / sync |
| Karim Salah | `@karimsalahguc` | Features (auth/DB, groups, E2E) + metrics & benchmarks |

## Everyone (≈ 1 hour)

1. `README.md` → `docs/REPORT.md` → `docs/PROTOCOLS.md` §1–5 and the sequence diagrams.
2. `server/core/router.js` — the `SEND` and `SYNC_REQUEST` handlers (the heart of the system).
3. `shared/protocol/binaryCodec.js` header comment (byte layout) and `server/protocols/framer.js`.
4. `client/js/outbox.js` + `client/js/sync.js` header comments (no loss / no duplication).
5. `docs/DEFENSE.md` — practise answering out loud in under a minute.

## Mahmoud Seyam — Networking / server core

| File | Know |
|---|---|
| `server/index.js`, `server/app.js` | startup, wiring, graceful shutdown (SIGINT → BYE), process-level error handlers |
| `server/discovery.js` | 0.0.0.0 binding, LAN IP selection, QR, mDNS (`.local`, multicast 224.0.0.251:5353), firewall |
| `server/transport/connection.js` | per-connection error boundary, serial queue, backpressure (`bufferedAmount` / `writableLength`) |
| `server/transport/wsServer.js` | HTTP upgrade, subprotocol negotiation, ping/pong, `setNoDelay` |
| `server/transport/tcpServer.js` | raw sockets, keep-alive, half-close, ECONNRESET handling |
| `server/transport/heartbeat.js` | dead-peer detection, RTT |
| `server/core/sessionManager.js`, `server/core/router.js` | multi-device fan-out, presence, dispatch rules |
| `tests/resilience.test.js`, `tests/interop.test.js`, `bench/scalability.js` | |

## Hazem Sherif — Protocols

| File | Know |
|---|---|
| `shared/protocol/schema.js` | message types, codes, tags, field types, strict validation |
| `shared/protocol/jsonCodec.js` | envelope `{v,type,id,ts,payload}`, error cases |
| `shared/protocol/binaryCodec.js`, `tlv.js`, `crc32.js` | every header byte, flags, TLV + varint, CRC-32 |
| `server/protocols/framer.js` | TCP stream reassembly, fatal vs non-fatal errors |
| `server/protocols/index.js` | `Sec-WebSocket-Protocol` negotiation |
| `tools/cli-client.js`, `docs/PROTOCOLS.md` | |
| `tests/codecs.test.js`, `tests/framer.test.js`, `bench/protocols.js`, `bench/udp-vs-tcp.js` | |

## Youssef Bassem — Client UI + reliability/sync

| File | Know |
|---|---|
| `client/js/main.js` | session flow (login → token → HELLO → sync → flush), frame handlers |
| `client/js/connection.js` | reconnect backoff + jitter, online/visibility triggers, NTP clock offset |
| `client/js/outbox.js`, `client/js/storage.js` | IndexedDB outbox, retransmission, ACK |
| `client/js/sync.js`, `client/js/state.js` | seq cursors, gap detection, dedup by serverMsgId, receipts → ticks |
| `client/js/ui.js`, `client/app.css`, `client/index.html` | rendering, keyed diff, keyboard/safe-area handling |
| `server/core/messageStore.js`, `server/core/dedup.js` | seq assignment, idempotent append |
| `tests/reliability.test.js`, `tests/e2e/ui.e2e.js`, `tools/lib/loadgen.js` | |

## Karim Salah — Features + metrics/benchmarks

| File | Know |
|---|---|
| `server/db/schema.sql`, `database.js`, `migrate.js` | tables, UNIQUE constraints, WAL, driver fallback |
| `server/features/auth.js` | bcrypt, token hashing, timing-safe login, logout revoke |
| `server/features/groups.js` | owner rules, CONV_UPDATE, system messages, encryption toggle |
| `client/js/crypto.js` | PBKDF2 (built on SHA-512), secretbox, nonce, threat model |
| `server/metrics/metrics.js`, `dashboard.js`, `dashboard/` | rolling rates, percentiles, SSE |
| `client/js/diagnostics.js`, `bench/*`, `docs/results/` | how each number in the report was produced |
| `tests/auth.test.js`, `tests/groups.test.js`, `tests/crypto.test.js`, `tests/db.test.js`, `tests/metrics.test.js` | |
