/**
 * crypto.js — symmetric end-to-end encryption for conversations.
 *
 * Layer: Application. Additional functionality #3: "symmetric end-to-end encryption".
 *
 * Design
 *  - Cipher: XSalsa20-Poly1305 (`nacl.secretbox` from TweetNaCl): authenticated encryption, so
 *    tampering or a wrong key is detected (decrypt returns null) instead of yielding garbage.
 *  - Key: 32 bytes = PBKDF2-HMAC-SHA512(passphrase, salt, ITERATIONS). The salt is random per
 *    conversation and stored on the server (public); the passphrase is shared out-of-band
 *    (e.g. said aloud) and NEVER sent to the server.
 *  - Nonce: 24 random bytes per message (XSalsa20's long nonce makes random nonces safe).
 *  - The server only ever stores/forwards {ciphertext, nonce} → it cannot read messages.
 *
 * Why not Web Crypto (crypto.subtle)? Phones open the app over plain http://<LAN-IP>, which is
 * not a "secure context", and browsers hide crypto.subtle there. TweetNaCl is pure JS and is
 * vendored in client/vendor (works offline, no CDN). crypto.getRandomValues — which TweetNaCl
 * uses for nonces — *is* available in insecure contexts.
 *
 * Limits (documented in the report): no forward secrecy (one static key per conversation),
 * passphrase strength = key strength, metadata (who/when/size) remains visible to the server.
 */

import { utf8Encode, utf8Decode, toBase64, fromBase64 } from '../../shared/protocol/bytes.js';

/** PBKDF2 work factor: slows down passphrase guessing; derived once per conversation. */
export const ITERATIONS = 20000;
export const KEY_BYTES = 32;

/** TweetNaCl: global `nacl` in the browser (vendor script) or injected in Node tests. */
function nacl() {
  const n = globalThis.nacl;
  if (!n) throw new Error('TweetNaCl not loaded');
  return n;
}

/**
 * PBKDF2 with HMAC-SHA512 built on nacl.hash (SHA-512), RFC 8018 §5.2.
 * Verified against Node's crypto.pbkdf2Sync in tests/crypto.test.js.
 * @param {Uint8Array} password
 * @param {Uint8Array} salt
 * @param {number} iterations
 * @param {number} dkLen
 */
export function pbkdf2Sha512(password, salt, iterations, dkLen) {
  const hash = nacl().hash;
  const B = 128; // SHA-512 block size
  const key = password.length > B ? hash(password) : password;
  // Pre-xored key blocks; inner/outer buffers are reused for every iteration.
  const inner = new Uint8Array(B + 64);
  const outer = new Uint8Array(B + 64);
  for (let i = 0; i < B; i++) {
    const k = i < key.length ? key[i] : 0;
    inner[i] = k ^ 0x36;
    outer[i] = k ^ 0x5c;
  }
  const hmac = (msg) => {
    let h;
    if (msg.length === 64) {
      inner.set(msg, B);
      h = hash(inner);
    } else {
      const buf = new Uint8Array(B + msg.length);
      buf.set(inner.subarray(0, B));
      buf.set(msg, B);
      h = hash(buf);
    }
    outer.set(h, B);
    return hash(outer);
  };
  const out = new Uint8Array(dkLen);
  for (let block = 1, off = 0; off < dkLen; block++, off += 64) {
    const s = new Uint8Array(salt.length + 4);
    s.set(salt);
    new DataView(s.buffer).setUint32(salt.length, block);
    let u = hmac(s);
    const t = u.slice();
    for (let i = 1; i < iterations; i++) {
      u = hmac(u);
      for (let j = 0; j < 64; j++) t[j] ^= u[j];
    }
    out.set(t.subarray(0, Math.min(64, dkLen - off)), off);
  }

  return out;
}

/**
 * Derive the 32-byte conversation key from the shared passphrase and the conversation salt.
 * @param {string} passphrase
 * @param {string} saltB64 conversation salt (base64, from the server)
 */
export function deriveKey(passphrase, saltB64, iterations = ITERATIONS) {
  return pbkdf2Sha512(
    utf8Encode(passphrase.normalize('NFC')),
    fromBase64(saltB64),
    iterations,
    KEY_BYTES,
  );
}

/**
 * Encrypt a UTF-8 message.
 * @returns {{ciphertext: string, nonce: string}} base64 fields for the SEND payload
 */
export function encryptText(text, key) {
  const n = nacl();
  const nonce = n.randomBytes(n.secretbox.nonceLength);
  const box = n.secretbox(utf8Encode(text), nonce, key);
  return { ciphertext: toBase64(box), nonce: toBase64(nonce) };
}

/**
 * Decrypt; returns null if the key is wrong or the ciphertext was modified (Poly1305 check).
 * @returns {string|null}
 */
export function decryptText(ciphertextB64, nonceB64, key) {
  try {
    const plain = nacl().secretbox.open(fromBase64(ciphertextB64), fromBase64(nonceB64), key);
    return plain ? utf8Decode(plain) : null;
  } catch {
    return null;
  }
}

/** Short, non-secret fingerprint of a key so members can compare they derived the same key. */
export function keyFingerprint(key) {
  const h = nacl().hash(key);
  return Array.from(h.subarray(0, 4), (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

export function keyToBase64(key) {
  return toBase64(key);
}

export function keyFromBase64(b64) {
  return fromBase64(b64);
}
