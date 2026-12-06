# Oral-Defense Study Guide

Each answer fits in under a minute. Read it, then **open the referenced function** and explain
it in your own words. Format: `file → function`.

---

## A. Network / link layer

**1. How do the phones find and reach the server?**
The server listens on `0.0.0.0` (all interfaces), so it accepts connections on its Wi-Fi IP. At startup we list the laptop's private IPv4 addresses (Wi-Fi first), print the URL and a QR code of it, and advertise `csen503-chat.local` over mDNS. Phones scan the QR code and open the page. → `server/discovery.js → lanAddresses, printQr, startMdns`; `server/index.js`.

**2. Why bind 0.0.0.0 and not 127.0.0.1?**
127.0.0.1 is the loopback interface and is only reachable from the laptop itself. 0.0.0.0 means "every interface", including the Wi-Fi NIC the phones talk to. → `server/config.js` (`host`).

**3. What is mDNS and why is it useful here?**
Multicast DNS: devices answer name queries for `*.local` names on multicast 224.0.0.251:5353, with no DNS server needed. The name stays the same even if DHCP gives the laptop a new IP. Some Android browsers don't resolve `.local`, so the IP and QR code remain the primary path. → `discovery.js → startMdns`.

**4. What can stop a phone from connecting even when the server runs fine?**
(1) The OS firewall blocks inbound connections. We print per-OS hints (`firewallHints`). (2) The Wi-Fi uses AP/client isolation, so the AP refuses to forward frames between wireless clients. Our fix is a phone hotspot. (3) The phone is on mobile data or on a different subnet.

**5. Which IP addressing do the devices use?**
Private IPv4 addresses (RFC 1918, e.g. 192.168.x.y/24) assigned by the access point's DHCP server. All devices share one subnet, so traffic goes phone → AP → laptop at layer 2 with no routing. → report §2.

## B. Transport layer

**6. Why WebSocket instead of raw TCP for the phones?**
Browsers cannot open raw TCP sockets. WebSocket is the standard way to get a persistent full-duplex TCP connection from a web page. It starts as an HTTP request with `Upgrade: websocket` and then adds message framing, so the browser receives whole messages. The CLI client shows raw TCP in addition. → `server/transport/wsServer.js → attachWebSocketServer`.

**7. Why not UDP for chat?**
UDP gives no delivery, ordering or duplicate guarantees and no congestion control. We would have to rebuild ACKs, retransmission and ordering ourselves. Our benchmark shows UDP losing 26.7–80.8 % of a 5000-message burst while TCP lost 0 %. → `bench/udp-vs-tcp.js`, `docs/results/udp-vs-tcp.json`.

**8. What happens if TCP delivers half a frame (or two and a half frames)?**
TCP is a byte stream, so message boundaries are not preserved. `LmpFramer.push` buffers bytes until it has the 22-byte header, reads `payloadLength` at offset 18, and waits for exactly `26 + N` bytes. It then cuts one frame and loops, so several frames in one chunk are all emitted. The test feeds 60 frames in random chunks of 1 byte to several KB. → `server/protocols/framer.js → push`; `tests/framer.test.js`.

**9. Why do you disable Nagle's algorithm?**
Nagle holds back small segments until the previous one is ACKed, to batch them. Chat frames are tiny and latency-sensitive, so `setNoDelay(true)` sends each one immediately. → `wsServer.js` (`req.socket.setNoDelay`), `tcpServer.js`.

**10. TCP is reliable — why do you still need ACKs, retransmission and sequence numbers?**
TCP is reliable only *within one connection*. If a phone's socket dies (Wi-Fi drop, screen lock), bytes in flight are lost with it. The sender cannot tell which messages the app actually processed: "message lost" and "ACK lost" look the same. A new connection is a new byte stream with no memory. So we need message IDs, an app-level ACK after storage, and resumable cursors. → `docs/PROTOCOLS.md §5`.

**11. How do you detect a dead connection (half-open socket)?**
Every 15 s the server sends an app-level `PING{t0}` and a WebSocket ping frame. Any received frame updates `lastFrameAt`. After ~35 s of silence the server terminates the connection. The client does the same in reverse. TCP keep-alive covers raw TCP. → `server/transport/heartbeat.js → startHeartbeat`; `client/js/connection.js → heartbeat`.

**12. How does the phone reconnect?**
The delay grows exponentially (0.5 s × 2^attempt, capped at 10 s) with *full jitter* (random between 0 and the cap), so phones don't reconnect in lock-step. It also reconnects immediately on the `online`, `visibilitychange` (screen back on) and `focus` events, because mobile browsers kill sockets while the phone sleeps. → `connection.js → scheduleReconnect, reconnectNow`.

**13. What does the server do when one client's socket closes abruptly?**
`ws`/`net` emit `close`. `Connection.handleClosed` runs once, and `router.onConnectionClosed` removes the session. If it was the user's last device, it updates `last_seen` and broadcasts `PRESENCE offline`. Metrics count it. Other connections never share state with this one, so they are not affected. → `server/transport/connection.js → handleClosed`; `server/core/router.js → onConnectionClosed`; `tests/resilience.test.js`.

**14. Can a malformed frame from one client crash the server?**
No. Every frame is decoded inside that connection's `try/catch` (`Connection.receive`), and handlers run in a per-connection promise chain whose errors become `ERROR` frames for that client only. Unexpected bugs are reported as `INTERNAL`, and process-level `uncaughtException` handlers log and keep running. → `connection.js → receive, replyError`; `server/index.js`.

**15. What is backpressure and how do you handle it?**
If a client reads slower than we write, data queues in memory (`ws.bufferedAmount` / `socket.writableLength`). Above 1 MiB we drop ephemeral frames (typing). Above 8 MiB we disconnect the slow client, which is safe because everything is in SQLite and it re-syncs on reconnect. → `connection.js → send`.

## C. Application-layer protocols

**16. What are your two application-layer protocols and how do they differ?**
JSON-WS: one JSON object per WebSocket text frame, `{v, type, id, ts, payload}`, fields by name. It is self-describing and readable. LMP: our binary protocol with a 22-byte header (magic, version, type, flags, reserved, seq, timestamp, length), a TLV payload with 1-byte tags, and a CRC-32. It is compact, integrity-checked and runs over raw TCP too. Both carry the same 26 message types. → `shared/protocol/jsonCodec.js`, `binaryCodec.js`, `schema.js`.

**17. Walk me through the LMP header byte by byte.**
`4C 4D` magic · `01` version · type code (e.g. `0x10` SEND) · flags (bit0 encrypted, bit1 compressed, bit2 ack-required, bit3 fragment) · reserved `00` · 4-byte frame seq · 8-byte ms timestamp · 4-byte payload length. Then the TLV payload, then the CRC-32 of everything before it. All big-endian. → `binaryCodec.js` header comment, `encode`.

**18. What is TLV and why use it?**
Tag-Length-Value: `[1-byte tag][varint length][value]`. Fields identify themselves by tag, so optional fields are simply omitted and the decoder knows how far to skip. The varint length makes short fields cost one length byte. → `shared/protocol/tlv.js → encodeObject, decodeObject, readVarint`.

**19. What does the CRC protect against that TCP's checksum doesn't?**
TCP's 16-bit ones'-complement checksum is weak (it misses e.g. swapped 16-bit words) and only covers one segment between two hops. Our CRC-32 covers the whole reassembled application frame end-to-end. That catches framing/reassembly bugs, corruption in memory or proxies, and a desynchronised stream. → `shared/protocol/crc32.js`; `PROTOCOLS.md §3.4`.

**20. What happens when an LMP frame fails the CRC?**
The decoder throws `ProtocolError(BAD_CRC, refId = frame seq)`, and the server answers `ERROR{code 6, refId}`. The frame is dropped and the connection stays open (over WebSocket the frame boundary is still known). Bad magic or an absurd length on raw TCP is *fatal*: we can no longer find frame boundaries, so we reply with ERROR and close. → `binaryCodec.js → decode, inspectHeader`; `tests/resilience.test.js`.

**21. How does a client choose a protocol, and how can it switch?**
Through the WebSocket subprotocol handshake: the client asks for `Sec-WebSocket-Protocol: lmp.v1` (or `json.v1`), and the server echoes the one it accepts. Switching = closing the socket and reconnecting with the other subprotocol. The outbox and sync guarantee nothing is lost. → `server/protocols/index.js → negotiate`; `client/js/connection.js → switchProtocol`.

**22. How can a JSON phone talk to an LMP phone?**
Both codecs decode into the same internal frame object, and the router only works with that object. When the router calls `conn.send(type, payload)`, each connection encodes with *its own* protocol. → `server/core/router.js → deliver`; `connection.js → send`; `tests/interop.test.js`.

**23. What does "correct message encapsulation" mean in your system?**
Every frame is validated against `schema.js` on decode *and* on encode: required fields, types, integer ranges, string byte limits, enums, unknown fields rejected, cross-field rules (body XOR ciphertext). Frame size is capped at 64 KiB. Violations produce typed `ERROR` frames (15 codes) that carry the offending frame's id. → `schema.js → validatePayload, validateObject`; `errors.js`.

**24. Why is LMP smaller but not faster?**
Measured: a 16-byte message is 138 B in LMP vs 287 B in JSON (−52 %), but encode+decode takes 5.8 µs vs 3.5 µs. `JSON.stringify/parse` are native C++ in V8, while our TLV + CRC-32 run in JavaScript. On the wire, LMP halved the server's outgoing bytes (150 vs 306 B per delivery). → `bench/protocols.js`, report §6.2.

**25. How do you version the protocols?**
Every frame carries the version (`v` / `version` byte), and `HELLO` repeats it. A mismatch → `UNSUPPORTED_VERSION`. The reserved byte and the unused flags leave room for v2 (compression, fragmentation). → `jsonCodec.js → decode`, `router.js → HELLO`.

## D. Reliability: loss, duplication, sync

**26. How do you guarantee no message loss?**
Two halves. (1) The client puts each message into a persistent IndexedDB outbox *before* sending, and keeps it until an `ACK` arrives. It retransmits on reconnect and on ACK timeout. (2) The server commits the message to SQLite *before* sending the ACK or delivering it. So an ACKed message is durable, and an un-ACKed one is still in the outbox. Offline recipients get it via sync. → `client/js/outbox.js → add, flush, retransmitExpired`; `server/core/router.js → SEND`; `messageStore.js → appendMessage`.

**27. How do you guarantee no duplication?**
The client generates a UUID `clientMsgId` once per message, and retransmissions reuse it. The table has `UNIQUE(sender_id, client_msg_id)`, and `appendMessage` returns the existing row with `duplicate: true` instead of inserting again. The server re-ACKs it but does not deliver it again. Receivers also ignore any `seq ≤ lastSeq` and dedup by `serverMsgId`. Test: the same id sent 5 times → stored once, delivered once. → `server/db/schema.sql`, `messageStore.js → appendMessage`, `dedup.js`, `client/js/sync.js → ingest`, `state.js → addMessages`.

**28. What happens if the server crashes after storing but before ACKing?**
The message is in SQLite but the sender never got the ACK, so it is still in the outbox. When the server is back, the client reconnects and retransmits with the same `clientMsgId`. The UNIQUE constraint finds it, and the server ACKs with the original `serverMsgId`/`seq` (`duplicate: true`). Recipients already have it, or get it once via sync. Result: no loss, no duplicate. → `tests/reliability.test.js` ("dedup survives the in-memory cache").

**29. And if the server crashes *before* the commit?**
Then nothing was stored and no ACK was sent. The outbox retransmits after reconnect and it is stored then. The SQLite transaction is atomic (`BEGIN IMMEDIATE … COMMIT`), so there are no half-written messages (WAL journal). → `server/db/database.js → transaction`; `tests/db.test.js`.

**30. Walk me through what happens when Phone B reconnects after being offline.**
`online`/`visibilitychange` → `reconnectNow` → new WebSocket → `HELLO{token}` → `HELLO_ACK` (conversations, users). The client sends `SYNC_REQUEST{cursors: [{conversationId, lastSeq}]}`. The server streams every message with a higher seq, in order and in pages, then a `done` frame. The client inserts them by seq, advances its cursors, sends a `DELIVERY_RECEIPT`, and flushes its outbox. Everything happens without a page refresh. → `client/js/main.js → handlers.HELLO_ACK`; `router.js → SYNC_REQUEST`; `sync.js → handleSyncResponse`.

**31. What is the per-conversation `seq` and why is it gap-free?**
Each conversation has a counter `last_seq`. `appendMessage` increments it and inserts the message in the same transaction, and Node runs handlers one at a time with synchronous SQLite, so two messages can never get the same or a skipped number (`UNIQUE(conversation_id, seq)` enforces it). Gap-free means a client can detect exactly what it missed with one integer. → `messageStore.js → appendMessage`.

**32. How does the client detect a missing message?**
`SyncEngine.ingest` keeps `lastSeq` = highest seq with no holes below it. If a message arrives with `seq > lastSeq + 1`, there is a gap: it still shows the message, but sends a scoped `SYNC_REQUEST` for that conversation. The cursor only advances over contiguous seqs. → `client/js/sync.js → ingest, requestScoped`.

**33. How do the ✓ / ✓✓ / blue ticks work?**
🕓 = in the outbox. ✓ = ACK received (stored on the server). ✓✓ = every other member's `deliveredSeq ≥ seq`. Blue ✓✓ = every other member's `readSeq ≥ seq`. Receipts are *cumulative* ("I have everything up to seq N"), like TCP's cumulative ACK, so one small frame covers many messages. → `client/js/state.js → statusOf`; `router.js → DELIVERY_RECEIPT, READ_RECEIPT`; `messageStore.js → markDelivered`.

**34. How does multi-device work?**
`SessionManager.byUser` maps a user to all their live connections. `deliver` sends to every connection of every member except the sending connection, so the sender's *other* devices also see the message. Each device keeps its own cursors and syncs independently. → `server/core/sessionManager.js`; `router.js → deliver`.

**35. How did you prove no loss / no duplication under stress?**
(1) Test: 10 clients × 200 messages in one group. Each client receives exactly 1800, in order, no dups, and the DB seq is gap-free. (2) The load generator with *chaos* randomly kills clients (no BYE) and revives them, then checks exactly-once for every client. (3) A 10-minute soak test does the same continuously. → `tests/reliability.test.js`; `tools/lib/loadgen.js → runLoad`; `tools/soak.js`.

## E. Features

**36. How do registration and login work, and how are passwords stored?**
`AUTH_REGISTER/LOGIN {username, password}` → bcrypt hash (salted, slow) stored in `users`. On success the server creates a random 256-bit token, stores only its SHA-256 in `sessions`, and returns the token once. The phone keeps it in localStorage and sends `HELLO{token}` on every reconnect, so you never type the password again. An unknown username is compared against a dummy hash, so timing doesn't reveal which usernames exist. → `server/features/auth.js → register, login, validateToken`.

**37. How does a user get full history on a new device?**
After `HELLO`, the new device has no cursors, so `SYNC_REQUEST` returns the newest 50 messages per conversation (`history: true`). Scrolling up sends `HISTORY_REQUEST{beforeSeq}` for older pages until `hasMore` is false. → `router.js → SYNC_REQUEST, HISTORY_REQUEST`; `client/js/sync.js → loadOlder`.

**38. How does group chat work?**
`GROUP_CREATE{name, memberIds}` creates a conversation of kind `group` with members. Messages fan out to every member's devices, and offline members get them via sync. Any member can add people or rename. Only the owner can remove others. When the owner leaves, ownership passes to the longest-standing member. Every change pushes `CONV_UPDATE` and a persisted system message. → `server/features/groups.js`.

**39. How is the encryption key derived, and why can't the server read messages?**
Members agree on a passphrase out-of-band (spoken aloud). Each phone computes `key = PBKDF2-HMAC-SHA512(passphrase, conversationSalt, 20 000 iterations)`. The salt is random per conversation and stored on the server; it is public. Messages are sealed with XSalsa20-Poly1305 (`nacl.secretbox`) and a fresh 24-byte random nonce. The server only receives `{ciphertext, nonce}` and never sees the passphrase or key. The dashboard's raw-row view shows `body = NULL`. → `client/js/crypto.js → deriveKey, encryptText, decryptText`; `tests/crypto.test.js`.

**40. Why not Web Crypto (AES-GCM)?**
`crypto.subtle` only exists in *secure contexts* (HTTPS or localhost). Phones open `http://192.168.x.y`, so it is undefined there. TweetNaCl is pure JS, audited and vendored (works offline). `crypto.getRandomValues`, which it uses for nonces, *is* available. We implemented PBKDF2 on `nacl.hash` and verified it against Node's `crypto.pbkdf2Sync`. → `crypto.js → pbkdf2Sha512`.

**41. What if two members type different passphrases?**
Poly1305 authentication fails, `secretbox.open` returns null, and the UI shows "Cannot decrypt — different passphrase?". Members compare the 8-hex-digit Key ID (a hash of the key, not the key) to confirm they derived the same one. → `crypto.js → keyFingerprint`.

**42. What are the limits of your encryption?**
No forward secrecy (one static key per conversation; if it leaks, past messages leak). The key is only as strong as the passphrase. Metadata (who, when, size, which conversation) is visible to the server. The derived key is cached in the phone's localStorage. System messages are not encrypted. → report §5, §7.

## F. Metrics and performance evaluation

**43. What metrics does the server expose and how are they computed?**
Active connections (total, per protocol, per user), peak, uptime, frames/bytes/messages per second over 1/10/60 s, totals, processing and end-to-end latency percentiles, heartbeat RTT, reconnects, sync replays, duplicates rejected, retransmits, errors by code, and a per-client table. Rates use 60 one-second buckets. Percentiles come from a ring buffer of recent samples. → `server/metrics/metrics.js → RollingRate, Histogram, Metrics.snapshot`.

**44. How does the dashboard update without refreshing?**
Server-Sent Events: `GET /api/metrics/stream` keeps one HTTP response open and writes a `data: {json}` line every second. `EventSource` in the page reconnects automatically. → `server/metrics/dashboard.js`; `dashboard/dashboard.js`.

**45. How did you measure latency without synchronized clocks?**
In benchmarks all clients run on one machine, so one clock gives exact `performance.now()` latency. On phones we use PING/PONG: RTT = (t3 − t0) − (t2 − t1), and the clock offset is estimated NTP-style, θ = ((t1 − t0) + (t2 − t3)) / 2, from the lowest-RTT sample. The sender stamps `clientTs` on the server clock (local + θ). The recipient computes the latency the same way and reports it in `DELIVERY_RECEIPT.e2eMs`. → `client/js/connection.js → onPong`; `client/js/main.js → onAccepted`.

**46. What do your scalability results show?**
From 2 to 100 clients (2 msg/s each), throughput scaled linearly to 180.7 msg/s with p50 latency ≈ 1 ms and p95 ≤ 4.8 ms. Server CPU reached 13.1 % of one core and RSS 90 MB, with every run exactly-once. The server is far from saturated at LAN-demo scale. → `bench/scalability.js`, `docs/results/scalability.json`.

**47. What did the encrypted-vs-unencrypted comparison show?**
Encrypt + decrypt of a 64-byte message costs about 3 + 3 µs. Key derivation is a one-time ~141 ms on the laptop. Every message grows by a fixed 40 bytes (16-byte tag + 24-byte nonce), which is +28.8 % on a 64-byte LMP SEND and more on JSON because of base64. End-to-end latency differences were within noise. → `bench/encryption.js`.

**48. How was "near vs far from the access point" measured?**
The app's Diagnostics sheet sends 100 PINGs over the current protocol, measures each RTT with `performance.now()`, counts timeouts as loss, and uploads the samples with a label (`near`/`far`) to `POST /api/diagnostics`. The server saves them to `docs/results/network/`, and `npm run bench:network` aggregates them (avg/p50/p95, loss, jitter). → `client/js/diagnostics.js → run`; `bench/network-conditions.js`.

## G. Code organisation / process

**49. Why is the protocol code in `shared/` and not in `server/`?**
The browser imports the *same files* (served at `/shared/...`). There is one implementation of each codec, so client and server can't drift apart, and the codec tests also test the phone's code. → `client/js/protocols/*.js` (re-exports).

**50. How do you test that the server is protocol-agnostic and robust?**
Integration tests start a real server on random ports with a temporary database and connect real WebSocket/TCP clients. Suites cover codecs, framer, reliability, resilience (abrupt kills, garbage input, heartbeat timeout), interop, auth, groups, crypto, both SQLite drivers and metrics, plus a headless-Chrome test with two "phones". → `tests/`, `tests/helpers/testServer.js`, `tests/e2e/ui.e2e.js`.
