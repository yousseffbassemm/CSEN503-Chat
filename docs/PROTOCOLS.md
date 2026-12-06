# Application-Layer Protocol Specification

This document specifies the two application-layer protocols of the CSEN 503 messaging system:

| | **Protocol A — JSON-WS** | **Protocol B — LMP (Lightweight Messaging Protocol)** |
|---|---|---|
| Syntax | UTF-8 JSON text, one object per frame | Binary: 22-byte header + TLV payload + CRC-32 |
| Field identification | Field **names** (self-describing) | 1-byte **tags** (schema needed to read it) |
| Binary data | base64 strings | raw bytes |
| Framing | WebSocket text frames (RFC 6455) | WebSocket binary frames, or length-prefix on raw TCP |
| Integrity | TCP checksum + WebSocket framing | + CRC-32 over every frame |
| Version | `v` field in the envelope | `version` byte in the header |
| Code | `shared/protocol/jsonCodec.js` | `shared/protocol/binaryCodec.js`, `tlv.js`, `crc32.js` |
| Typical size of a short chat message | ~250 B | ~110 B |

Both protocols carry the **same message types with the same semantics**, defined once in
`shared/protocol/schema.js`. The server decodes either protocol into the same internal frame
object `{type, id, ts, payload}`, so the core (`server/core/router.js`) is protocol-agnostic and a
JSON phone can chat with an LMP phone or the raw-TCP CLI.

---

## 1. Transports and negotiation

| Endpoint | Transport | Protocols |
|---|---|---|
| `ws://<server>:8080/ws` | WebSocket over TCP | JSON-WS (`Sec-WebSocket-Protocol: json.v1`) or LMP (`lmp.v1`) |
| `<server>:9090` | raw TCP byte stream | LMP only (recognised by its magic bytes `0x4C4D`) |

- Protocol selection over WebSocket uses the **standard RFC 6455 subprotocol handshake**: the
  client lists the subprotocol it wants in `Sec-WebSocket-Protocol`; the server echoes the one it
  accepts (`server/protocols/index.js → negotiate`). No offer → JSON-WS.
- Switching protocol = closing the socket and reconnecting with the other subprotocol. Because
  of the outbox + sync design (§5) this loses nothing, so the phone UI can switch live.
- JSON-WS frames must be WebSocket **text** frames; LMP frames must be **binary** frames.
  The wrong opcode is answered with `ERROR BAD_FRAME`.

## 2. Protocol A — JSON-WS syntax

Every WebSocket text frame is exactly one JSON object, the **envelope**:

```json
{ "v": 1, "type": "SEND", "id": 7, "ts": 1767225600000, "payload": { "...": "..." } }
```

| Key | Type | Meaning |
|---|---|---|
| `v` | integer | protocol version; must be `1` → else `UNSUPPORTED_VERSION` |
| `type` | string | message type name (table in §6) → else `UNKNOWN_TYPE` |
| `id` | u32 | sender's frame counter; errors reference it as `refId` |
| `ts` | u64 | sender clock in ms since the Unix epoch |
| `payload` | object | validated against the type's schema (§6) |

Rules: no other envelope keys; payload fields must have the declared types; **unknown payload
fields are rejected** (strict v1); absent optional fields are omitted (never `null` on the wire);
binary fields (`ciphertext`, `nonce`, `salt`) are standard base64; the whole frame is at most
`maxFramePayload` (64 KiB) of UTF-8.

## 3. Protocol B — LMP binary syntax

### 3.1 Frame layout (big-endian / network byte order)

| Offset | Size | Field | Description |
|---:|---:|---|---|
| 0 | 2 | `magic` | `0x4C 0x4D` ("LM"). Wrong → `BAD_MAGIC`, connection closed (stream desynchronised) |
| 2 | 1 | `version` | `1`. Other → `UNSUPPORTED_VERSION` |
| 3 | 1 | `type` | message type code (§6) |
| 4 | 1 | `flags` | bit0 `ENCRYPTED`, bit1 `COMPRESSED`, bit2 `ACK_REQUIRED`, bit3 `FRAGMENT`, bits 4–7 must be 0 |
| 5 | 1 | `reserved` | must be 0 |
| 6 | 4 | `seq` | sender's frame counter (= JSON `id`) |
| 10 | 8 | `timestamp` | sender clock, ms since epoch (= JSON `ts`) |
| 18 | 4 | `payloadLength` | N, number of payload bytes; > 64 KiB → `TOO_LARGE`, connection closed |
| 22 | N | `payload` | TLV-encoded fields (§3.2) |
| 22+N | 4 | `crc32` | CRC-32 (IEEE, as zlib/Ethernet) over bytes `[0, 22+N)`. Mismatch → `BAD_CRC` |

Fixed overhead: **26 bytes** per frame. Flags are derived from content by the encoder
(`ENCRYPTED` when the frame carries ciphertext, `ACK_REQUIRED` on `SEND`). v1 never sends
`COMPRESSED`/`FRAGMENT`; a receiver that sees them answers `UNSUPPORTED_FLAG`.

### 3.2 TLV payload

Each field is `[tag: 1 byte][length: unsigned LEB128 varint][value: length bytes]`, in ascending
tag order; absent optional fields are omitted.

| Schema type | Value encoding |
|---|---|
| `u8` / `u16` / `u32` / `u64` | fixed-width big-endian (1 / 2 / 4 / 8 bytes); length must match exactly |
| `bool` | 1 byte, `0` or `1` |
| `str` | UTF-8 bytes (invalid UTF-8 → `VALIDATION`) |
| `bytes` (b64 in JSON) | raw bytes — no base64 inflation |
| `list<u32>` | n × 4 bytes |
| object (`MESSAGE`, `CONVERSATION`…) | nested TLV |
| `list<object>` | repeated `[varint itemLength][nested TLV]` |

Decoding is strict: unknown tag, duplicated tag, wrong fixed width, truncation, or a list longer
than its limit → `VALIDATION`/`BAD_FRAME`/`TOO_LARGE`. After TLV decoding the payload goes
through the same schema validation as JSON (required fields, ranges, string limits, cross-field
rules).

### 3.3 Framing on raw TCP

TCP delivers a **byte stream**, not messages: one `read` may contain half a frame or several
frames. `server/protocols/framer.js` buffers bytes until it has the 22-byte header, reads
`payloadLength`, waits until all `26 + N` bytes are present, then cuts exactly one frame —
**length-prefix framing**, no delimiters or escaping. The header is validated *before* waiting for
the body, so a garbage stream (e.g. an HTTP request sent to the TCP port) is rejected at once.
`tests/framer.test.js` feeds 60 frames in random chunks from 1 byte to several frames at a time.
Over WebSocket, each binary WebSocket message carries exactly one LMP frame (WebSocket already
frames messages), and the same decoder validates it.

### 3.4 Why a CRC when TCP already has a checksum?

TCP's checksum is a 16-bit ones'-complement sum, checked per segment: it misses some error
patterns (e.g. reordered 16-bit words) and does not protect data inside the endpoints or in
proxies. LMP's CRC-32 covers the whole **reassembled application frame end-to-end**, so it also
catches bugs in our own framing/reassembly and corruption anywhere between the two codecs.

## 4. Connection state machine (both protocols)

```mermaid
stateDiagram-v2
    [*] --> Connected: TCP/WebSocket established
    Connected --> Connected: AUTH_REGISTER / AUTH_LOGIN → AUTH_RESULT(token)
    Connected --> Connected: PING → PONG
    Connected --> Authenticated: HELLO(token) → HELLO_ACK
    Connected --> Closed: no HELLO within 30 s / fatal ERROR
    Authenticated --> Authenticated: SEND→ACK, SYNC_REQUEST→SYNC_RESPONSE*, receipts, groups, TYPING, PING/PONG
    Authenticated --> Closed: BYE / socket closed / heartbeat timeout (~35 s silent) / slow consumer
    Closed --> [*]
```

- Before `HELLO`, only `HELLO`, `AUTH_REGISTER`, `AUTH_LOGIN`, `PING`, `PONG`, `BYE` are accepted;
  anything else → `ERROR NOT_AUTHENTICATED`.
- A server→client type sent by a client → `ERROR WRONG_DIRECTION`.
- Every error is reported with an `ERROR` frame whose `refId` is the offending frame's `id`/`seq`.
  Only *fatal* errors (LMP stream desynchronised) close the connection; everything else leaves the
  connection usable. Frames of one connection are processed strictly in arrival order.

## 5. Reliability semantics

| Guarantee | Mechanism |
|---|---|
| **No loss** | The client keeps every outgoing message in a persistent **outbox** (IndexedDB) until it receives the `ACK`; it retransmits on every reconnect and after an ACK timeout (exponential backoff). The server commits to SQLite **before** sending `ACK` or `DELIVER` (write-ahead). |
| **No duplication** | Each `SEND` carries a client-generated UUID `clientMsgId`. `UNIQUE(sender_id, client_msg_id)` makes `SEND` idempotent: a retransmission is re-ACKed with the original `serverMsgId`/`seq` and `duplicate: true`, but never stored or delivered again. Receivers additionally drop any `seq ≤ lastSeq` (and dedup by `serverMsgId`). |
| **Ordering / gap detection** | The server assigns a gap-free, per-conversation `seq` inside the same transaction as the insert. A receiver that sees `seq > lastSeq + 1` knows exactly what it missed and requests it with a scoped `SYNC_REQUEST`. |
| **Instant offline sync** | On every (re)connect the client sends `SYNC_REQUEST {cursors: [{conversationId, lastSeq}]}`; the server streams **every** message with a higher `seq` in order, in pages, then a final `SYNC_RESPONSE {done: true}`. Conversations without a cursor (new device) get the newest page (`history: true`); older pages come from `HISTORY_REQUEST`. |
| **Receipts** | `DELIVERY_RECEIPT`/`READ_RECEIPT` are **cumulative** (“everything up to seq N”), like TCP's cumulative ACK: one small frame covers any number of messages, and lost receipts are repaired by the next one. |
| **Liveness** | App-level `PING {t0}` / `PONG {t0, t1, t2}` every 15 s in both directions + WebSocket ping frames + TCP keep-alive; a peer silent for ~35 s is terminated (half-open detection). |

### Why app-level reliability on top of TCP?

TCP guarantees in-order, loss-free delivery **only within one connection**. When a phone's
socket dies (Wi-Fi drop, screen lock), bytes in flight — and bytes already ACKed by the peer's
kernel but not yet processed by the app — are lost with the connection, and the sender cannot know
which ones. A new connection starts a new byte stream. Therefore message identity
(`clientMsgId`), acknowledgement (`ACK` after commit), and resumption (`seq` cursors) must exist
at the application layer.

## 6. Message catalogue

<!-- BEGIN GENERATED (npm run docs:protocols) -->

### Message types

| Code | Type | Direction | Purpose |
|---:|---|---|---|
| 0x01 | `HELLO` | C → S | Authenticate this connection with a session token (every (re)connect) |
| 0x02 | `HELLO_ACK` | S → C | Session accepted: user, conversations (with receipt cursors), user directory |
| 0x03 | `AUTH_REGISTER` | C → S | Create an account |
| 0x04 | `AUTH_LOGIN` | C → S | Log in, obtain a session token |
| 0x05 | `AUTH_RESULT` | S → C | Result of register/login (token on success) |
| 0x10 | `SEND` | C → S | Submit a chat message (retransmitted until ACKed) |
| 0x11 | `ACK` | S → C | Message persisted: clientMsgId → serverMsgId + seq |
| 0x12 | `DELIVER` | S → C | A new message in one of your conversations |
| 0x13 | `DELIVERY_RECEIPT` | both | Cumulative “received up to seq N” (+ e2e latency sample) |
| 0x14 | `READ_RECEIPT` | both | Cumulative “read up to seq N” |
| 0x20 | `SYNC_REQUEST` | C → S | Catch up after (re)connect: per-conversation lastSeq cursors |
| 0x21 | `SYNC_RESPONSE` | S → C | A page of messages (catch-up or history); `done` ends the response |
| 0x22 | `HISTORY_REQUEST` | C → S | Older messages before a seq (infinite scroll upward) |
| 0x30 | `TYPING` | both | Typing indicator (ephemeral, never stored) |
| 0x31 | `PRESENCE` | S → C | User came online / went offline / registered |
| 0x40 | `GROUP_CREATE` | C → S | Create a group with initial members |
| 0x41 | `GROUP_JOIN` | C → S | Add members to a group |
| 0x42 | `GROUP_LEAVE` | C → S | Leave a group, or (owner) remove a member |
| 0x43 | `GROUP_UPDATE` | C → S | Rename a group |
| 0x44 | `CONV_UPDATE` | S → C | Full conversation object after any change (or removal) |
| 0x45 | `DIRECT_OPEN` | C → S | Open/create the 1:1 conversation with a user |
| 0x46 | `CONV_SETTINGS` | C → S | Turn end-to-end encryption on/off for a conversation |
| 0x50 | `PING` | both | Heartbeat / RTT probe (t0 = sender clock) |
| 0x51 | `PONG` | both | Heartbeat reply with t0, t1 (recv), t2 (send) for NTP-style offset |
| 0x7E | `BYE` | both | Polite close (reason “logout” revokes the token) |
| 0x7F | `ERROR` | S → C | Error code + message + refId of the offending frame |

### Payload fields per message type

JSON-WS uses the field **names**; LMP uses the **tags** (1 byte each, TLV).

#### HELLO (0x01, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `token` | str (≤ 128 B) | **required** |
| 2 | `deviceId` | str (≤ 64 B) | **required** |
| 3 | `protocolVersion` | u8 | **required** |
| 4 | `clientName` | str (≤ 64 B) | optional |

#### HELLO_ACK (0x02, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `userId` | u32 | **required** |
| 2 | `username` | str (≤ 32 B) | **required** |
| 3 | `serverTime` | u64 | **required** |
| 4 | `heartbeatMs` | u32 | **required** |
| 5 | `connectionId` | u32 | **required** |
| 6 | `protocol` | str (≤ 16 B) | **required** |
| 7 | `conversations` | list<CONVERSATION> (≤ 500) | **required** |
| 8 | `users` | list<USER> (≤ 1000) | **required** |

#### AUTH_REGISTER (0x03, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `username` | str (≤ 32 B) | **required** |
| 2 | `password` | str (≤ 128 B, ≥ 4) | **required** |

#### AUTH_LOGIN (0x04, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `username` | str (≤ 32 B) | **required** |
| 2 | `password` | str (≤ 128 B, ≥ 1) | **required** |

#### AUTH_RESULT (0x05, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `ok` | bool | **required** |
| 2 | `token` | str (≤ 128 B) | optional |
| 3 | `userId` | u32 | optional |
| 4 | `username` | str (≤ 32 B) | optional |
| 5 | `error` | str (≤ 200 B) | optional |

#### SEND (0x10, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `clientMsgId` | str (≤ 64 B, ≥ 8) | **required** |
| 2 | `conversationId` | u32 | **required** |
| 3 | `body` | str (≤ 4096 B) | optional |
| 4 | `ciphertext` | bytes (≤ 4112 B; base64 in JSON) | optional |
| 5 | `nonce` | bytes (≤ 24 B; base64 in JSON) | optional |
| 6 | `clientTs` | u64 | **required** |
| 7 | `attempt` | u8 | optional |

Rule: exactly one of `body` / `ciphertext`; `nonce` (24 bytes) present iff `ciphertext` is.

#### ACK (0x11, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `clientMsgId` | str (≤ 64 B) | **required** |
| 2 | `serverMsgId` | u64 | **required** |
| 3 | `conversationId` | u32 | **required** |
| 4 | `seq` | u32 | **required** |
| 5 | `serverTs` | u64 | **required** |
| 6 | `duplicate` | bool | **required** |

#### DELIVER (0x12, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `message` | MESSAGE | **required** |

#### DELIVERY_RECEIPT (0x13, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `upToSeq` | u32 | **required** |
| 3 | `userId` | u32 | optional |
| 4 | `e2eMs` | u32 | optional |

#### READ_RECEIPT (0x14, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `upToSeq` | u32 | **required** |
| 3 | `userId` | u32 | optional |

#### SYNC_REQUEST (0x20, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `cursors` | list<CURSOR> (≤ 500) | **required** |
| 2 | `pageSize` | u16 | optional |
| 3 | `scope` | list<u32> (≤ 500) | optional |

#### SYNC_RESPONSE (0x21, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `messages` | list<MESSAGE> (≤ 500) | **required** |
| 3 | `hasMore` | bool | **required** |
| 4 | `history` | bool | **required** |
| 5 | `done` | bool | **required** |
| 6 | `requestId` | u32 | optional |

#### HISTORY_REQUEST (0x22, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `beforeSeq` | u32 | **required** |
| 3 | `limit` | u16 | optional |

#### TYPING (0x30, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `typing` | bool | **required** |
| 3 | `userId` | u32 | optional |

#### PRESENCE (0x31, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `userId` | u32 | **required** |
| 2 | `username` | str (≤ 32 B) | optional |
| 3 | `online` | bool | **required** |
| 4 | `lastSeen` | u64 | optional |

#### GROUP_CREATE (0x40, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `name` | str (≤ 64 B, ≥ 1) | **required** |
| 2 | `memberIds` | list<u32> (≤ 256) | **required** |

#### GROUP_JOIN (0x41, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `userIds` | list<u32> (≤ 256) | **required** |

#### GROUP_LEAVE (0x42, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `userId` | u32 | optional |

#### GROUP_UPDATE (0x43, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `name` | str (≤ 64 B, ≥ 1) | **required** |

#### CONV_UPDATE (0x44, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversation` | CONVERSATION | **required** |
| 2 | `removed` | bool | optional |
| 3 | `requestId` | u32 | optional |

#### DIRECT_OPEN (0x45, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `peerUserId` | u32 | **required** |

#### CONV_SETTINGS (0x46, C → S)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `encrypted` | bool | **required** |

#### PING (0x50, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `t0` | u64 | **required** |

#### PONG (0x51, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `t0` | u64 | **required** |
| 2 | `t1` | u64 | **required** |
| 3 | `t2` | u64 | **required** |

#### BYE (0x7E, both)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `reason` | str (≤ 200 B) | optional |

#### ERROR (0x7F, S → C)

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `code` | u16 | **required** |
| 2 | `name` | str (≤ 32 B) | **required** |
| 3 | `message` | str (≤ 300 B) | **required** |
| 4 | `refId` | u32 | optional |

### Shared sub-objects

#### USER

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `userId` | u32 | **required** |
| 2 | `username` | str (≤ 32 B) | **required** |
| 3 | `online` | bool | **required** |
| 4 | `lastSeen` | u64 | optional |

#### MEMBER

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `userId` | u32 | **required** |
| 2 | `deliveredSeq` | u32 | **required** |
| 3 | `readSeq` | u32 | **required** |

#### CONVERSATION

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `kind` | str (≤ 8 B) ∈ {direct, group} | **required** |
| 3 | `name` | str (≤ 64 B) | optional |
| 4 | `ownerId` | u32 | optional |
| 5 | `members` | list<MEMBER> (≤ 256) | **required** |
| 6 | `lastSeq` | u32 | **required** |
| 7 | `encrypted` | bool | **required** |
| 8 | `salt` | bytes (≤ 16 B; base64 in JSON) | **required** |
| 9 | `createdAt` | u64 | **required** |

#### MESSAGE

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `serverMsgId` | u64 | **required** |
| 2 | `conversationId` | u32 | **required** |
| 3 | `seq` | u32 | **required** |
| 4 | `senderId` | u32 | **required** |
| 5 | `clientMsgId` | str (≤ 64 B) | **required** |
| 6 | `kind` | str (≤ 8 B) ∈ {text, system} | **required** |
| 7 | `body` | str (≤ 4096 B) | optional |
| 8 | `ciphertext` | bytes (≤ 4112 B; base64 in JSON) | optional |
| 9 | `nonce` | bytes (≤ 24 B; base64 in JSON) | optional |
| 10 | `clientTs` | u64 | **required** |
| 11 | `serverTs` | u64 | **required** |

#### CURSOR

| Tag | Field | Type | Presence |
|---:|---|---|---|
| 1 | `conversationId` | u32 | **required** |
| 2 | `lastSeq` | u32 | **required** |

### Error codes

| Code | Name |
|---:|---|
| 1 | `BAD_FRAME` |
| 2 | `UNSUPPORTED_VERSION` |
| 3 | `UNKNOWN_TYPE` |
| 4 | `VALIDATION` |
| 5 | `TOO_LARGE` |
| 6 | `BAD_CRC` |
| 7 | `BAD_MAGIC` |
| 8 | `NOT_AUTHENTICATED` |
| 9 | `AUTH_FAILED` |
| 10 | `FORBIDDEN` |
| 11 | `NOT_FOUND` |
| 12 | `CONFLICT` |
| 13 | `UNSUPPORTED_FLAG` |
| 14 | `WRONG_DIRECTION` |
| 15 | `INTERNAL` |

### Limits

| Limit | Value |
|---|---:|
| `maxFramePayload` | 65536 |
| `maxBodyBytes` | 4096 |
| `maxCipherBytes` | 4112 |
| `nonceBytes` | 24 |
| `saltBytes` | 16 |
| `maxListItems` | 500 |
| `maxMembers` | 256 |
| `syncPageSize` | 100 |

### Example: the same `SEND` frame in both protocols

JSON-WS (146 bytes):

```json
{"v":1,"type":"SEND","id":7,"ts":1767225600000,"payload":{"clientMsgId":"6f1c2b1e-4a7d","conversationId":3,"body":"Hi!","clientTs":1767225600000}}
```

LMP (62 bytes):

```text
4c 4d                    magic "LM"
01                       version 1
10                       type 0x10 SEND
04                       flags 0x04 ACK_REQUIRED
00                       reserved
00 00 00 07              seq (frame id) = 7
00 00 01 9b 76 da a8 00  timestamp (ms)
00 00 00 24              payloadLength = 36
01 0d 36 66 31 63 32 62 31 65 2d 34 61 37 64… TLV tag 1 (clientMsgId), len 13
02 04 00 00 00 03        TLV tag 2 (conversationId), len 4
03 03 48 69 21           TLV tag 3 (body), len 3
06 08 00 00 01 9b 76 da a8 00… TLV tag 6 (clientTs), len 8
73 68 e4 44              CRC-32 over the 58 bytes above
```

<!-- END GENERATED -->

## 7. Sequence diagrams

### 7.1 Login, session and catch-up

```mermaid
sequenceDiagram
    participant P as Phone
    participant S as Server
    participant DB as SQLite
    P->>S: WebSocket upgrade, Sec-WebSocket-Protocol: lmp.v1
    S-->>P: 101 Switching Protocols (lmp.v1)
    P->>S: AUTH_LOGIN {username, password}
    S->>DB: bcrypt.compare, INSERT session(SHA-256(token))
    S-->>P: AUTH_RESULT {ok, token, userId}
    P->>S: HELLO {token, deviceId, protocolVersion: 1}
    S-->>P: HELLO_ACK {conversations, users}
    S-->>P: (others) PRESENCE {online: true}
    P->>S: SYNC_REQUEST {cursors: [{conversationId, lastSeq}]}
    S-->>P: SYNC_RESPONSE pages … {done: true}
```

### 7.2 Sending a message (SEND → ACK → DELIVER)

```mermaid
sequenceDiagram
    participant A as Phone A (JSON-WS)
    participant S as Server
    participant DB as SQLite
    participant B as Phone B (LMP)
    A->>A: outbox.put(clientMsgId) — status ⏳
    A->>S: SEND {clientMsgId, conversationId, body}
    S->>DB: BEGIN; seq = last_seq + 1; INSERT; COMMIT
    S-->>A: ACK {clientMsgId, serverMsgId, seq} — status ✓
    A->>A: outbox.delete(clientMsgId)
    S-->>B: DELIVER {message}
    B->>S: DELIVERY_RECEIPT {upToSeq: seq, e2eMs}
    S-->>A: DELIVERY_RECEIPT {userId: B, upToSeq} — status ✓✓
    B->>S: READ_RECEIPT {upToSeq} (chat open)
    S-->>A: READ_RECEIPT — status read (blue ✓✓)
```

### 7.3 Offline and instant reconnect sync

```mermaid
sequenceDiagram
    participant A as Phone A
    participant S as Server
    participant B as Phone B
    Note over B: airplane mode — socket dies, lastSeq = 41 saved
    A->>S: SEND m42, m43
    S-->>A: ACK seq 42, 43
    Note over S: B offline → messages stay in SQLite only
    Note over B: back online ('online' event) → reconnect immediately
    B->>S: HELLO {token}
    S-->>B: HELLO_ACK
    B->>S: SYNC_REQUEST {cursors: [{conv, lastSeq: 41}]}
    S-->>B: SYNC_RESPONSE {messages: [42, 43], done: true}
    Note over B: rendered at once, no refresh
```

### 7.4 Lost ACK → retransmission → idempotent re-ACK

```mermaid
sequenceDiagram
    participant A as Phone A
    participant S as Server
    A->>S: SEND {clientMsgId: X, attempt: 1}
    S->>S: stored as seq 17
    S--xA: ACK (lost: socket died)
    Note over A: reconnect; outbox still holds X
    A->>S: SEND {clientMsgId: X, attempt: 2}
    S->>S: UNIQUE(sender, X) hit → not stored again
    S-->>A: ACK {seq: 17, duplicate: true}
```

## 8. Versioning and extensibility

- Both protocols carry a version (`v` / `version` byte) on **every** frame, and `HELLO` repeats it,
  so a server can reject or adapt to old clients explicitly.
- v1 is strict (unknown fields are errors) so that malformed input is caught early. A future v2
  can add fields with new tags; TLV allows decoders to skip unknown tags if v2 chooses to relax this.
- Reserved header byte and flag bits (`COMPRESSED`, `FRAGMENT`) leave room for compression and
  fragmentation of large payloads without changing the header layout.
