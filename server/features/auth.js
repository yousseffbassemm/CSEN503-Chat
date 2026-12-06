/**
 * auth.js — user registration, login and session tokens.
 *
 * Layer: Application. Additional functionality #1: "user registration and persistent database
 * storage, enabling retrieval of full message history across devices".
 *
 * Flow:  AUTH_REGISTER / AUTH_LOGIN {username, password}
 *          → AUTH_RESULT {ok, token, userId}
 *        HELLO {token, deviceId}          (every (re)connect, on any protocol/device)
 *          → HELLO_ACK {conversations, users, …}
 * - Passwords: bcrypt (salted, deliberately slow) via bcryptjs (pure JS → no native build).
 * - Tokens: 256-bit random, sent to the client once; the DB stores only SHA-256(token).
 * - A phone keeps its token in localStorage, so after any reconnect it re-authenticates
 *   silently with HELLO — no password prompt.
 */

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { ErrorCode, ProtocolError } from '../../shared/protocol/errors.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * @param {{db: import('../db/database.js').Database, config: object, metrics: object}} deps
 */
export function createAuth({ db, config, metrics }) {
  const q = (sql) => db.prepare(sql);
  // Used to make "unknown user" take as long as "wrong password" (no username enumeration).
  const dummyHash = bcrypt.hashSync('timing-equaliser', 4);

  function getUserById(id) {
    return q('SELECT id, username, created_at, last_seen FROM users WHERE id = ?').get(id);
  }

  function getUserByName(username) {
    return q('SELECT * FROM users WHERE username = ?').get(username);
  }

  /** Directory of all users (for starting direct chats / adding group members). */
  function listUsers() {
    return q('SELECT id, username, last_seen FROM users ORDER BY username COLLATE NOCASE').all();
  }

  function touchLastSeen(userId, ts = Date.now()) {
    q('UPDATE users SET last_seen = ? WHERE id = ?').run(ts, userId);
  }

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    q('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
      sha256(token),
      userId,
      now,
      now + config.sessionTtlMs,
    );
    return token;
  }

  /** @returns {{user: {id:number, username:string}, tokenHash: string} | null} */
  function validateToken(token, deviceId) {
    const h = sha256(token);
    const row = q(
      `SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    ).get(h);
    if (!row || row.expires_at < Date.now()) return null;
    if (deviceId) q('UPDATE sessions SET device_id = ? WHERE token_hash = ?').run(deviceId, h);
    return { user: { id: row.id, username: row.username }, tokenHash: h };
  }

  function revokeTokenHash(tokenHash) {
    q('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  /**
   * Register a new account and open a session.
   * @throws {ProtocolError} CONFLICT if the username is taken
   */
  async function register(username, password) {
    if (getUserByName(username))
      throw new ProtocolError(ErrorCode.CONFLICT, 'username already taken');
    const hash = await bcrypt.hash(password, config.bcryptRounds);
    let id;
    try {
      ({ lastInsertRowid: id } = q(
        'INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)',
      ).run(username, hash, Date.now()));
    } catch {
      // lost a race with a concurrent registration of the same name (UNIQUE constraint)
      throw new ProtocolError(ErrorCode.CONFLICT, 'username already taken');
    }
    id = Number(id);
    return { user: { id, username }, token: createSession(id) };
  }

  /** @returns {Promise<{user, token} | null>} null on bad credentials */
  async function login(username, password) {
    const row = getUserByName(username);
    const ok = await bcrypt.compare(password, row ? row.password_hash : dummyHash);
    if (!row || !ok) return null;
    return { user: { id: row.id, username: row.username }, token: createSession(row.id) };
  }

  /**
   * Protocol handlers (wired by the router). `services` gives access to presence broadcast.
   */
  function handlers(services) {
    return {
      async AUTH_REGISTER(conn, { payload }) {
        try {
          const { user, token } = await register(payload.username, payload.password);
          conn.send('AUTH_RESULT', { ok: true, token, userId: user.id, username: user.username });
          // Let everyone's directory learn about the new account immediately.
          services.sessions.broadcast('PRESENCE', {
            userId: user.id,
            username: user.username,
            online: false,
          });
        } catch (err) {
          if (!(err instanceof ProtocolError)) throw err;
          metrics.inc('authFailures');
          conn.send('AUTH_RESULT', { ok: false, error: err.message });
        }
      },
      async AUTH_LOGIN(conn, { payload }) {
        const res = await login(payload.username, payload.password);
        if (!res) {
          metrics.inc('authFailures');
          conn.send('AUTH_RESULT', { ok: false, error: 'invalid username or password' });
          return;
        }
        conn.send('AUTH_RESULT', {
          ok: true,
          token: res.token,
          userId: res.user.id,
          username: res.user.username,
        });
      },
    };
  }

  return {
    register,
    login,
    createSession,
    validateToken,
    revokeTokenHash,
    getUserById,
    getUserByName,
    listUsers,
    touchLastSeen,
    handlers,
  };
}
