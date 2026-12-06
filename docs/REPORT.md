# Real-Time Client-Server Messaging System — Design Document

**CSEN 503 · Winter 2026 · Team: Mahmoud Seyam, Hazem Sherif, Youssef Bassem, Karim Salah** · Repository: `README.md`; protocol spec: `docs/PROTOCOLS.md`; all numbers come from `docs/results/*.json` (`npm run bench`).

## 1. Overview & architecture

- **Setup:** one laptop runs the Node.js server; each member's phone runs a mobile web app (no install) over the same Wi-Fi. A terminal client (`npm run cli`) speaks raw TCP.
- **Server modules:** `transport/` (WebSocket, raw TCP, heartbeat) → `protocols/` (JSON-WS + LMP codecs, framer) → `core/router.js` (protocol-agnostic: SEND/ACK/DELIVER, sync, receipts) → `core/messageStore.js` (SQLite) · `features/` (auth, groups) · `metrics/` (counters, live dashboard).
- **Shared protocol code:** `shared/protocol/` is imported by the server, the browser and the tests, so client and server can never disagree on the format.
- **Interop:** both protocols decode to the same `{type, id, ts, payload}` object, so a JSON-WS phone, an LMP phone and the LMP-over-TCP CLI chat in one conversation (`tests/interop.test.js`).

## 2. Network / link layer

- **LAN, client-server:** all devices on one Wi-Fi subnet (private IPv4, e.g. 192.168.x.y, assigned by the AP's DHCP); no Internet needed (TweetNaCl vendored, no CDN).
- **Binding:** server listens on `0.0.0.0` (all interfaces), HTTP+WebSocket on one port (8080), raw TCP on 9090, UDP echo on 9091 (benchmark only).
- **Discovery:** startup prints every private IPv4 (Wi-Fi first), a **QR code** of the URL (phones scan, no typing) and advertises **mDNS/Bonjour** `csen503-chat.local` (`_http._tcp`), stable even if DHCP changes the IP.
- **Pitfalls handled:** per-OS firewall hints printed at startup; campus Wi-Fi with **AP/client isolation** blocks phone→laptop traffic → fallback is a phone hotspot (in `docs/DEMO.md`).

## 3. Transport layer

- **TCP everywhere for chat:** phones use **WebSocket** (RFC 6455: TCP + HTTP upgrade + message framing; browsers cannot open raw sockets); CLI uses **raw TCP** with our own length-prefix framing. **UDP rejected for chat:** no delivery, ordering or dedup guarantees — measured below.
- **Raw TCP is a byte stream:** `framer.js` reads the 22-byte LMP header, takes `payloadLength`, and cuts exactly one frame, whether bytes arrive split or coalesced (tested with 1-byte … multi-frame random chunks).
- **Nagle off** (`setNoDelay`) for small, latency-sensitive frames; TCP keep-alive on raw sockets.
- **Liveness:** app-level `PING{t0}`/`PONG{t0,t1,t2}` every 15 s both ways + WebSocket ping frames; a peer silent for ~35 s is terminated (half-open phones). Client reconnects with **exponential backoff + full jitter** (0.5 → 10 s) and **immediately** on `online`, `visibilitychange` and `focus`.
- **Why reliability on top of TCP:** TCP is loss-free only *within one connection*; when a phone's socket dies, in-flight bytes vanish and the sender cannot know which messages arrived. Hence app-level IDs, ACKs and resumable cursors:
  - **No loss:** client **outbox** in IndexedDB keeps each message until its `ACK`, retransmits on reconnect / timeout; server commits to SQLite **before** ACK and fan-out (write-ahead).
  - **No duplication:** client UUID `clientMsgId` + `UNIQUE(sender_id, client_msg_id)` → retransmits are re-ACKed, never stored or delivered twice; receivers also drop `seq ≤ lastSeq`.
  - **Instant offline sync:** gap-free per-conversation `seq`; on every reconnect `SYNC_REQUEST{lastSeq per conversation}` → server streams everything newer, paged; gaps trigger a scoped re-sync.
- **Graceful socket handling:** each connection has its own decode/handler error boundary and serial queue; abrupt close → session cleanup + `PRESENCE offline`; slow consumers are dropped above 8 MiB queued (they re-sync). SIGINT sends `BYE` to all.

## 4. Application layer — two protocols

| | **A: JSON-WS** | **B: LMP (custom binary)** |
|---|---|---|
| Syntax | one JSON object per WebSocket text frame: `{v, type, id, ts, payload}` | 22-B header + TLV payload + CRC-32, big-endian |
| Fields | by **name**, binary data as base64 | by **1-byte tag**, `[tag][varint len][value]`, raw bytes |
| Transport | WebSocket text frames | WebSocket binary frames **and** raw TCP |
| Integrity / version | TCP + strict schema; `v` field | + **CRC-32** per frame; `version` byte |

- **LMP header:** `magic 0x4C4D (2) · version (1) · type (1) · flags (1: ENCRYPTED, COMPRESSED, ACK_REQUIRED, FRAGMENT) · reserved (1) · seq (4) · timestamp ms (8) · payloadLength (4)`; then payload, then `CRC-32 (4)` over header+payload → **26 B fixed overhead**.
- **Shared semantics (26 types):** `HELLO/HELLO_ACK`, `AUTH_REGISTER/LOGIN/RESULT`, `SEND → ACK → DELIVER`, `DELIVERY/READ_RECEIPT` (cumulative), `SYNC_REQUEST/RESPONSE`, `HISTORY_REQUEST`, `TYPING`, `PRESENCE`, `GROUP_CREATE/JOIN/LEAVE/UPDATE`, `CONV_UPDATE`, `DIRECT_OPEN`, `CONV_SETTINGS`, `PING/PONG`, `ERROR`, `BYE`.
- **Correct encapsulation:** strict validation on decode *and* encode (types, ranges, unknown fields, 64 KiB frame / 4 KiB body limits); errors → `ERROR{code, name, message, refId}` to that client only. LMP rejects bad magic, version, length, CRC, flags. Negotiation via the standard **`Sec-WebSocket-Protocol`** header (`json.v1` / `lmp.v1`); phones switch protocol live in Settings.
- **Trade-off:** JSON-WS is self-describing and debuggable; LMP is compact, CRC-protected and works on raw TCP, but needs the schema to read.

## 5. Additional features

- **Registration + persistent storage:** bcrypt-hashed passwords; 256-bit session tokens stored as SHA-256; SQLite (WAL) tables `users, sessions, conversations, conversation_members, messages, receipts`; auto-login on reconnect; a new device gets the newest 50 messages then scrolls up through **full history** (`HISTORY_REQUEST`). Falls back to built-in `node:sqlite` if the native driver fails.
- **Group chat:** create, add, remove (owner), leave (ownership passes on), rename; fan-out to every member's devices (multi-device), offline members catch up via sync; UI shows member list, presence, sender names/colours, per-member delivered/read cursors; changes logged as system messages.
- **Symmetric E2E encryption:** per-conversation toggle; key = **PBKDF2-HMAC-SHA512**(shared passphrase, random per-conversation salt, 20 000 iterations) derived on the phone; messages sealed with **XSalsa20-Poly1305** (`nacl.secretbox`), random 24-B nonce each. Server stores/forwards **ciphertext only** (dashboard shows raw rows: `body = NULL`). Pure-JS crypto because `crypto.subtle` is unavailable on `http://` LAN pages. **Limits:** passphrase shared out-of-band, no forward secrecy, metadata (who/when/size) visible to the server.
- **UDP vs TCP comparison** (advanced option): echo benchmark below.

## 6. Performance evaluation

- **Setup:** Apple M1 Max laptop, Node v26.9; server in its own process; clients on the same machine (loopback, one clock → exact latency). Phone Wi-Fi adds the radio RTT (metric 6.5).
- **6.1 Latency** (500 sequential messages, SEND → recipient DELIVER, ms):

| Protocol | avg | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| JSON-WS | 0.215 | 0.184 | 0.340 | 0.531 |
| LMP / WebSocket | 0.214 | 0.177 | 0.311 | 0.995 |
| LMP / raw TCP | 0.162 | 0.145 | 0.223 | 0.491 |

- **6.2 Protocol comparison** (`DELIVER` frame; codec = encode + decode): LMP is smaller, JSON is cheaper to process in JavaScript (V8's native `JSON` vs our JS TLV + CRC).

| Body size | JSON-WS bytes | LMP bytes | LMP saving | JSON codec µs | LMP codec µs |
|---|---:|---:|---:|---:|---:|
| 16 B | 287 | 138 | 51.9 % | 3.45 | 5.84 |
| 256 B | 527 | 380 | 27.9 % | 4.53 | 8.68 |
| 4096 B | 4367 | 4220 | 3.4 % | 22.62 | 48.12 |

  - Under load (10 clients in one group, 20 msg/s each, 10 s): same throughput (~194 msg/s, no loss); server sent **306.4 B per delivery with JSON-WS vs 150.2 B with LMP** (5.39 MB vs 2.64 MB); server CPU 1247 ms vs 1394 ms.
- **6.3 Scalability** (each client 2 msg/s to a neighbour, 10 s, mixed protocols; every run verified exactly-once):

| Clients | 2 | 10 | 25 | 50 | 100 |
|---|---:|---:|---:|---:|---:|
| Throughput (msg/s) | 3.6 | 18.1 | 45.1 | 90.4 | 180.7 |
| e2e p50 / p95 (ms) | 1.17 / 3.61 | 1.30 / 4.77 | 1.12 / 3.35 | 0.95 / 2.55 | 0.86 / 2.96 |
| Server CPU / RSS | 0.9 % / 77 MB | 3.3 % / 79 MB | 5.6 % / 84 MB | 8.7 % / 88 MB | 13.1 % / 90 MB |

- **Reliability soak** (10 min, 36 simulated phones, a random phone killed without warning every 3–7 s): 19 747 messages, 285 abrupt disconnects, **0 lost, 0 duplicated**, 0 server errors; server RSS 84.5 → 87.1 MB (`docs/results/soak.json`).
- **6.4 Encrypted vs unencrypted** (additional-feature comparison): encrypt + decrypt costs **3.16 + 2.65 µs** for 64 B and 42.0 + 54.7 µs for 4 KiB; key derivation is a one-time **141 ms** (p50, laptop). Size overhead is a fixed 40 B (16-B tag + 24-B nonce): LMP 64-B SEND 146 → 188 B (+28.8 %), JSON-WS 230 → 323 B (+40.4 %, base64). End-to-end p50 for 64-B messages: LMP 0.148 → 0.160 ms, JSON-WS 0.181 → 0.169 ms, i.e. within measurement noise.
- **6.5 Network conditions (near vs far from the AP):** one iPhone (Safari, JSON-WS), 100 PINGs per position via in-app Diagnostics (`docs/results/network-conditions.json`). **Near:** p50 15 ms, avg 23.75 ms, p95 60 ms, jitter 16.7 ms, 0 % loss. **Far:** p50 16 ms, avg 24.04 ms, p95 65 ms, jitter 16.5 ms, 0 % loss. Near and far were nearly identical: at our test distance, distance did not measurably change RTT or loss; the Wi-Fi hop itself (vs ≈ 1 ms e2e p50 on loopback) dominates.
- **6.6 UDP vs TCP** (echo, loopback): paced (1 msg / 2 ms), both lose nothing (p50 RTT 64 B: UDP 0.231 ms, TCP 0.167 ms). Burst of 5000: **UDP loses 0 / 26.7 / 62.7 / 80.8 %** at 64 / 512 / 1400 / 8192 B (receive-buffer overflow, no retransmission) while **TCP loses 0 %**. This confirms TCP for chat.

<p class="figs"><img src="figures/protocol-size.svg" alt="DELIVER frame size, JSON-WS vs LMP"><img src="figures/udp-tcp-burst.svg" alt="Burst delivery, UDP vs TCP"></p>

## 7. Limitations & future work

- Single server process, no horizontal scaling; SQLite is enough for a LAN demo (≈ 180 msg/s used 13 % of one core).
- No forward secrecy or key verification beyond a key fingerprint; passphrase strength = key strength; metadata visible.
- Plain HTTP on the LAN (no TLS, no service worker); HTTPS with a local CA would enable Web Crypto and offline caching.
- LMP v1 reserves `COMPRESSED`/`FRAGMENT` flags but does not implement them; LMP codec could be made faster (preallocated buffers, native CRC).
