-- schema.sql — persistent storage for users, sessions, conversations, messages, receipts.
-- Layer: Application (feature: registration + persistent storage, reliability: seq/dedup).

-- Registered accounts. Passwords are bcrypt hashes, never plaintext.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  last_seen     INTEGER
);

-- Login sessions. We store SHA-256(token), so a leaked DB does not leak usable tokens.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id  TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Direct (1:1) and group conversations. last_seq is the per-conversation sequence counter.
-- direct_key = "minUserId:maxUserId" makes each pair of users share exactly one direct chat.
CREATE TABLE IF NOT EXISTS conversations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL CHECK (kind IN ('direct', 'group')),
  name       TEXT,
  owner_id   INTEGER REFERENCES users(id),
  direct_key TEXT    UNIQUE,
  last_seq   INTEGER NOT NULL DEFAULT 0,
  encrypted  INTEGER NOT NULL DEFAULT 0,
  enc_salt   TEXT    NOT NULL,           -- base64 16-byte KDF salt for E2E encryption
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at       INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON conversation_members(user_id);

-- Messages. The two UNIQUE constraints ARE the reliability guarantees:
--   UNIQUE(conversation_id, seq)       → a gap-free, totally ordered log per conversation
--   UNIQUE(sender_id, client_msg_id)   → idempotent SEND: a retransmission can never be stored twice
-- Encrypted messages have body = NULL and ciphertext/nonce set (server never sees plaintext).
CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,   -- global serverMsgId
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq             INTEGER NOT NULL,
  sender_id       INTEGER NOT NULL,
  client_msg_id   TEXT    NOT NULL,
  kind            TEXT    NOT NULL DEFAULT 'text',
  body            TEXT,
  ciphertext      TEXT,
  nonce           TEXT,
  encrypted       INTEGER NOT NULL DEFAULT 0,
  client_ts       INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  UNIQUE (conversation_id, seq),
  UNIQUE (sender_id, client_msg_id)
);

-- Cumulative receipts per (conversation, member), like TCP's cumulative ACK:
-- "this member has received / read everything up to seq N".
CREATE TABLE IF NOT EXISTS receipts (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delivered_seq   INTEGER NOT NULL DEFAULT 0,
  read_seq        INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
