# Design Decisions (ADR log)

Each entry: **Decision** — alternatives considered — **why**. Numbered in the order they were made.

## Platform and structure

1. **Node.js (≥ 22.5), plain JavaScript ES modules with JSDoc, no build step.**
   Alternatives: TypeScript, Python/asyncio, Java. Why: one language on server, browser and
   tools; no compile step to break during the demo; every file can be read and explained as-is.

2. **One shared, isomorphic protocol implementation in `/shared/protocol/`** (served to the
   browser at `/shared/…`, imported by the server, the CLI, tests and benchmarks).
   Alternative: separate client and server codecs ("same spec, two implementations").
   Why: client and server can never disagree on the format; the codec tests cover the browser
   code too. `client/js/protocols/*.js` simply re-export the shared modules.

3. **Express 5 for HTTP, `ws` 8 for WebSocket, `net` for raw TCP, `dgram` for UDP.**
   Why: the spec allows libraries ("you do not have to code a TCP socket from scratch"); `ws` is
   the de-facto Node WebSocket library and exposes `bufferedAmount`, ping/pong and subprotocols.

4. **HTTP and WebSocket share one port (8080, path `/ws`); raw TCP on 9090; UDP echo on 9091.**
   Why: phones need a single URL; the extra ports are for the CLI client and benchmarks.

## Network / link layer

5. **Bind `0.0.0.0`, print every private IPv4 (Wi-Fi first), print a QR code, advertise mDNS
   `csen503-chat.local`, print firewall hints per OS.** Why: the #1 demo risk is "phone cannot
   reach laptop"; QR avoids typing IPs, mDNS gives a stable name if DHCP changes the IP, and the
   hints address the usual blocker (OS firewall). AP/client isolation on campus Wi-Fi is handled
   operationally: bring a phone hotspot (documented in DEMO.md).

6. **Plain HTTP on the LAN by default (no HTTPS).** Alternative: self-signed TLS. Why: phones
   show scary certificate warnings for self-signed certs, costing demo time. Consequence: no
   `crypto.subtle` and no service worker on phones (not a secure context) → see decision 24.

## Transport layer

7. **TCP for all chat traffic (WebSocket for browsers, raw TCP for the CLI); UDP only in a
   benchmark.** Why: chat needs reliable, ordered delivery; with UDP we would re-implement
   retransmission, ordering and congestion control. Browsers cannot open raw TCP sockets, so
   phones use WebSocket (TCP + HTTP upgrade + message framing).

8. **`setNoDelay(true)` (Nagle off) on every socket.** Why: chat frames are tiny and
   latency-sensitive; Nagle would hold them back up to an RTT waiting for more data.

9. **Liveness: app-level PING/PONG every 15 s in both directions + WebSocket ping frames + TCP
   keep-alive; terminate after ~35 s of silence.** Why: a phone that loses Wi-Fi or locks its
   screen leaves a half-open TCP connection that TCP itself may not notice for hours. App-level
   PING also gives RTT on every protocol/transport. Unauthenticated sockets are closed after 30 s.

10. **Client reconnect: exponential backoff (0.5 s → 10 s) with full jitter, plus immediate
    reconnect on `online`, `visibilitychange` (page visible) and `focus`.** Why: mobile browsers
    suspend sockets when the screen locks; jitter avoids reconnect storms after a server restart.

11. **Backpressure in `Connection.send()`:** above 1 MiB queued, ephemeral frames (typing) are
    dropped; above 8 MiB the slow client is disconnected. Why: a stalled phone must not make the
    server buffer unbounded memory or slow others. Safe because every chat message is in SQLite
    and the client re-syncs on reconnect.

## Application layer — protocols

12. **Protocol negotiation with the RFC 6455 subprotocol header** (`json.v1` / `lmp.v1`).
    Alternative: sniff the first frame. Why: it is the standard mechanism, explicit, and visible
    in DevTools; switching protocol = reconnect with the other subprotocol.

13. **LMP header exactly as specified (22 bytes + CRC-32 trailer); payload is TLV with a varint
    length.** Alternatives: fixed 2-byte lengths, protobuf, MessagePack. Why: hand-designed so we
    can explain every byte; varint keeps short fields at 1 length byte; TLV is self-delimiting.

14. **CRC-32 (IEEE) over header + payload.** Alternative: rely on TCP's checksum, or a hash.
    Why: catches corruption and framing bugs end-to-end (see PROTOCOLS.md §3.4); standard, cheap,
    and verifiable against zlib.

15. **Strict validation in both protocols, on decode *and* encode** (unknown fields/tags are
    errors in v1). Alternative: ignore unknown fields. Why: "correct message encapsulation with
    no errors" — bugs are caught at the boundary; encode-side validation catches our own bugs.

16. **Errors never crash anything:** every decode/handler error becomes an `ERROR {code, name,
    message, refId}` frame for that connection only; only LMP stream desynchronisation is fatal
    (cannot find the next frame boundary). Process-level handlers log and continue.

17. **Per-connection processing queue** (promise chain). Why: some handlers are async (bcrypt);
    without the queue a client's frames could be handled out of order (e.g. HELLO before the
    preceding login finished). Error replies also go through the queue to keep order.

18. **Frame limit 64 KiB; message body ≤ 4 KiB; sync pages split by size.** Why: bounded memory
    per frame; sync/history pages are chunked so no frame can exceed the limit.

## Reliability

19. **Write-ahead: the message is committed to SQLite before ACK and before fan-out.** Why: an
    ACKed message can never be lost, even if the server crashes right after.

20. **Idempotent SEND: client-generated UUID `clientMsgId`, `UNIQUE(sender_id, client_msg_id)`,
    plus an in-memory LRU fast path (`dedup.js`).** Why: the client must retransmit when it does
    not see an ACK (it cannot distinguish "message lost" from "ACK lost"); idempotency makes
    at-least-once delivery effectively exactly-once. The DB constraint survives restarts.

21. **Gap-free per-conversation `seq` assigned in the same transaction as the insert.**
    Alternative: timestamps or global ids only. Why: lets clients detect gaps and resume with a
    single integer cursor per conversation; Node's single thread + synchronous SQLite = no races.

22. **SYNC streams *everything* after the cursor (paged, then `done`); a device with no cursor
    gets only the newest 50 and scrolls up via HISTORY_REQUEST.** Why: guarantees offline catch-up
    while a brand-new device does not download years of history at login.

23. **Cumulative receipts** (`receipts` table: `delivered_seq`, `read_seq` per member) instead of
    one row per message per recipient. Why: O(1) storage per member, one small frame acknowledges
    any number of messages, lost receipts are repaired by the next — same idea as TCP's
    cumulative ACK.

## Features

24. **E2E encryption with TweetNaCl `secretbox` (XSalsa20-Poly1305), key = PBKDF2-HMAC-SHA512
    (passphrase, per-conversation random salt, 20 000 iterations), random 24-byte nonce per
    message.** Alternatives: Web Crypto AES-GCM (unavailable on http:// LAN pages), scrypt
    (extra dependency). Why: works in insecure contexts, vendored (no CDN), authenticated
    encryption detects wrong keys/tampering. PBKDF2 is implemented on `nacl.hash` and verified
    against Node's `crypto.pbkdf2Sync`. 20 000 iterations ≈ 0.15 s on a laptop, ≈ 0.5–1 s on a
    phone, done once per conversation; the derived key is cached in the browser's localStorage
    (documented limitation: anyone with the unlocked phone can read it).

25. **Encryption is a per-conversation setting (CONV_SETTINGS) shared by all members; each
    message also carries its own encrypted flag.** Server-generated system messages ("alice
    added bob") stay plaintext — they are metadata the server knows anyway.

26. **Passwords: bcrypt (bcryptjs, pure JS); sessions: 256-bit random tokens, stored as
    SHA-256.** Unknown usernames are compared against a dummy hash so timing does not reveal
    which usernames exist.

27. **SQLite via `better-sqlite3` (optional dependency) with automatic fallback to the built-in
    `node:sqlite`; WAL mode; `synchronous=NORMAL`.** Why: zero-setup database file; if the native
    addon fails to build, `npm install` still succeeds and the server still runs. Both drivers are
    covered by `tests/db.test.js`.

28. **Groups: creator is owner; any member may add or rename; only the owner may remove others;
    owner leaving passes ownership on; new members can read earlier history.** Every change is
    pushed as `CONV_UPDATE` and logged as a persisted system message (so offline members see it).

## Metrics and evaluation

29. **Live dashboard over Server-Sent Events** (`/api/metrics/stream`) rather than a third
    WebSocket. Why: one-way push is exactly what a dashboard needs, works with plain `EventSource`
    and auto-reconnects. (A third application protocol, used only for monitoring.)

30. **Latency without synchronized clocks:** RTT from PING/PONG; one-way ≈ RTT/2; clock offset
    estimated NTP-style θ = ((t1 − t0) + (t2 − t3)) / 2 from the best (lowest-RTT) of recent
    samples. The sender stamps `clientTs` on the *server* clock (local + θ); the recipient
    computes e2e = (local + θ) − clientTs and reports it in `DELIVERY_RECEIPT.e2eMs`.
    Benchmarks run all clients on one machine (one clock), so their numbers are exact.

31. **Benchmarks write raw JSON/CSV to `docs/results/` and SVG charts to `docs/figures/`;
    the report quotes only those files.** Phone-only measurements (near/far Wi-Fi) are uploaded by
    the in-app Diagnostics page and aggregated by `bench/network-conditions.js`.

## Process / deliverables

32. **Module ownership follows the four areas of the brief:** Mahmoud Seyam — server core;
    Hazem Sherif — protocols; Youssef Bassem — client + reliability; Karim Salah — features,
    metrics and benchmarks (`docs/TEAM.md`, `../COMMIT_PLAN.md`).

33. **Report PDF printed by headless Google Chrome (`--print-to-pdf`) from Markdown
    rendered by `marked`, fixed CSS (A4, 11 pt, single spacing, 15 mm margins); page count
    verified with `pdf-lib`.** Alternatives: pandoc (not installed), md-to-pdf (downloads a
    Chromium). Falls back to `md-to-pdf` via npx if no Chrome/Chromium/Edge is found.

34. **No service worker.** Service workers require a secure context, which plain-HTTP LAN pages
    are not; the web app manifest still allows "Add to Home Screen". Offline data lives in
    IndexedDB instead.

## Added during benchmarking and documentation

35. **Scalability starts at 2 clients, not 1.** One client has nobody to deliver to, so end-to-end
    latency is undefined; 2 is the smallest meaningful setup. Steps: 2, 5, 10, 25, 50, 100.

36. **Benchmarks run the server as a separate process** (`bench/lib/serverProc.js`) so that its
    CPU and memory (from `/api/metrics`) are not mixed with the load generator's.

37. **Load generator mirrors the real client's reliability logic** (outbox, retransmit,
    cursors, sync on reconnect, dedup) and verifies exactly-once delivery for every client at the
    end of every run — benchmarks double as correctness tests. `--chaos` adds abrupt kills.

38. **Reported finding: LMP is smaller but slower to encode/decode in JavaScript** (V8's native
    `JSON` vs our JS TLV + CRC-32). We report it as measured rather than tuning the benchmark;
    the size win (−52 % at 16 B, half the server's outgoing bytes) is what matters on Wi-Fi.

39. **UDP-vs-TCP uses dedicated echo servers in their own process** (`bench/lib/echoServers.js`)
    so both transports are measured with identical, minimal server logic; the chat server's UDP
    echo port allows the same test across two laptops.

40. **Browser end-to-end test uses `puppeteer-core` with the installed Chrome** (dev dependency,
    no browser download). It runs separately (`npm run test:ui`) so CI and `npm test` do not need
    a browser.

41. **Phone near/far numbers are never estimated.** Until the team runs the in-app diagnostics,
    `docs/results/network-conditions.json` and the report say `TODO(measure on phones)`.

42. **The README is the project's front page; the 3-page design document is `docs/REPORT.md` →
    `docs/REPORT.pdf`** (the spec allows either). `npm run report -- --input README.md --out
    docs/README.pdf` prints the README with the same stylesheet if a TA asks for it.

## Stretch goals

43. **HTTPS mode is optional** (`npm run cert` creates a self-signed certificate whose SANs
    include every LAN IP and the mDNS name; `HTTPS=1 npm start`). Plain HTTP stays the default
    because self-signed warnings cost demo time; HTTPS makes the page a secure context (Web
    Crypto, service workers) and protects the session token on the wire. Covered by
    `tests/https.test.js`.

44. **No SSE/REST chat transport.** The brief lists it as an optional third protocol. We already
    use SSE (a third standard application protocol) for the live dashboard; adding a second chat
    transport path would add demo risk without adding a graded item, so it stays future work.

45. **UDP vs TCP implemented as a benchmark** (advanced option) — `bench/udp-vs-tcp.js`.
