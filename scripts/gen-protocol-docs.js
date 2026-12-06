#!/usr/bin/env node
/**
 * gen-protocol-docs.js — regenerates the message/field/error tables and example frames in
 * docs/PROTOCOLS.md straight from shared/protocol/schema.js, so the written spec can never
 * drift from the code. Run: npm run docs:protocols
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MESSAGE_TYPES,
  USER,
  MEMBER,
  CONVERSATION,
  MESSAGE,
  CURSOR,
  LIMITS,
} from '../shared/protocol/schema.js';
import { ErrorCode } from '../shared/protocol/errors.js';
import * as J from '../shared/protocol/jsonCodec.js';
import * as B from '../shared/protocol/binaryCodec.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'docs', 'PROTOCOLS.md');

const SUB = new Map([
  [USER, 'USER'],
  [MEMBER, 'MEMBER'],
  [CONVERSATION, 'CONVERSATION'],
  [MESSAGE, 'MESSAGE'],
  [CURSOR, 'CURSOR'],
]);
const DIR = { c2s: 'C → S', s2c: 'S → C', both: 'both' };

function typeLabel(f) {
  switch (f.type) {
    case 'str':
      return `str (≤ ${f.max} B${f.min ? `, ≥ ${f.min}` : ''})${f.enum ? ` ∈ {${f.enum.join(', ')}}` : ''}`;
    case 'b64':
      return `bytes (≤ ${f.max} B; base64 in JSON)`;
    case 'list':
      return `list<${SUB.get(f.of)}> (≤ ${f.max})`;
    case 'obj':
      return SUB.get(f.of);
    case 'u32list':
      return `list<u32> (≤ ${f.max})`;
    default:
      return f.type;
  }
}

function fieldTable(schema) {
  const rows = Object.entries(schema)
    .filter(([n]) => !n.startsWith('__'))
    .map(
      ([n, f]) =>
        `| ${f.tag} | \`${n}\` | ${typeLabel(f)} | ${f.optional ? 'optional' : '**required**'} |`,
    );
  return ['| Tag | Field | Type | Presence |', '|---:|---|---|---|', ...rows].join('\n');
}

const out = [];
out.push('### Message types\n');
out.push('| Code | Type | Direction | Purpose |');
out.push('|---:|---|---|---|');
const PURPOSE = {
  HELLO: 'Authenticate this connection with a session token (every (re)connect)',
  HELLO_ACK: 'Session accepted: user, conversations (with receipt cursors), user directory',
  AUTH_REGISTER: 'Create an account',
  AUTH_LOGIN: 'Log in, obtain a session token',
  AUTH_RESULT: 'Result of register/login (token on success)',
  SEND: 'Submit a chat message (retransmitted until ACKed)',
  ACK: 'Message persisted: clientMsgId → serverMsgId + seq',
  DELIVER: 'A new message in one of your conversations',
  DELIVERY_RECEIPT: 'Cumulative “received up to seq N” (+ e2e latency sample)',
  READ_RECEIPT: 'Cumulative “read up to seq N”',
  SYNC_REQUEST: 'Catch up after (re)connect: per-conversation lastSeq cursors',
  SYNC_RESPONSE: 'A page of messages (catch-up or history); `done` ends the response',
  HISTORY_REQUEST: 'Older messages before a seq (infinite scroll upward)',
  TYPING: 'Typing indicator (ephemeral, never stored)',
  PRESENCE: 'User came online / went offline / registered',
  GROUP_CREATE: 'Create a group with initial members',
  GROUP_JOIN: 'Add members to a group',
  GROUP_LEAVE: 'Leave a group, or (owner) remove a member',
  GROUP_UPDATE: 'Rename a group',
  CONV_UPDATE: 'Full conversation object after any change (or removal)',
  DIRECT_OPEN: 'Open/create the 1:1 conversation with a user',
  CONV_SETTINGS: 'Turn end-to-end encryption on/off for a conversation',
  PING: 'Heartbeat / RTT probe (t0 = sender clock)',
  PONG: 'Heartbeat reply with t0, t1 (recv), t2 (send) for NTP-style offset',
  BYE: 'Polite close (reason “logout” revokes the token)',
  ERROR: 'Error code + message + refId of the offending frame',
};
for (const [name, d] of Object.entries(MESSAGE_TYPES)) {
  out.push(
    `| 0x${d.code.toString(16).padStart(2, '0').toUpperCase()} | \`${name}\` | ${DIR[d.dir]} | ${PURPOSE[name] ?? ''} |`,
  );
}

out.push('\n### Payload fields per message type\n');
out.push('JSON-WS uses the field **names**; LMP uses the **tags** (1 byte each, TLV).\n');
for (const [name, d] of Object.entries(MESSAGE_TYPES)) {
  out.push(
    `#### ${name} (0x${d.code.toString(16).padStart(2, '0').toUpperCase()}, ${DIR[d.dir]})\n`,
  );
  out.push(fieldTable(d.schema));
  if (d.check)
    out.push(
      '\nRule: exactly one of `body` / `ciphertext`; `nonce` (24 bytes) present iff `ciphertext` is.',
    );
  out.push('');
}

out.push('### Shared sub-objects\n');
for (const [schema, name] of SUB) {
  out.push(`#### ${name}\n`);
  out.push(fieldTable(schema));
  out.push('');
}

out.push('### Error codes\n');
out.push('| Code | Name |');
out.push('|---:|---|');
for (const [k, v] of Object.entries(ErrorCode)) out.push(`| ${v} | \`${k}\` |`);

out.push('\n### Limits\n');
out.push('| Limit | Value |');
out.push('|---|---:|');
for (const [k, v] of Object.entries(LIMITS)) out.push(`| \`${k}\` | ${v} |`);

// Example: the same SEND in both encodings.
const example = {
  type: 'SEND',
  id: 7,
  ts: 1767225600000,
  payload: {
    clientMsgId: '6f1c2b1e-4a7d',
    conversationId: 3,
    body: 'Hi!',
    clientTs: 1767225600000,
  },
};
const json = J.encode(example);
const lmp = Buffer.from(B.encode(example));
const hex = lmp.toString('hex').match(/.{2}/g);
const fmt = (from, to) => hex.slice(from, to).join(' ');
out.push('\n### Example: the same `SEND` frame in both protocols\n');
out.push(`JSON-WS (${Buffer.byteLength(json)} bytes):\n`);
out.push('```json\n' + json + '\n```\n');
out.push(`LMP (${lmp.length} bytes):\n`);
out.push('```text');
out.push(`${fmt(0, 2).padEnd(24)} magic "LM"`);
out.push(`${fmt(2, 3).padEnd(24)} version 1`);
out.push(`${fmt(3, 4).padEnd(24)} type 0x10 SEND`);
out.push(`${fmt(4, 5).padEnd(24)} flags 0x04 ACK_REQUIRED`);
out.push(`${fmt(5, 6).padEnd(24)} reserved`);
out.push(`${fmt(6, 10).padEnd(24)} seq (frame id) = 7`);
out.push(`${fmt(10, 18).padEnd(24)} timestamp (ms)`);
out.push(`${fmt(18, 22).padEnd(24)} payloadLength = ${lmp.length - 26}`);
let p = 22;
const end = lmp.length - 4;
const names = Object.fromEntries(
  Object.entries(MESSAGE_TYPES.SEND.schema).map(([n, f]) => [f.tag, n]),
);
while (p < end) {
  const tag = lmp[p];
  const len = lmp[p + 1]; // all example fields are < 128 bytes → 1-byte varint
  out.push(
    `${fmt(p, p + 2 + len)
      .padEnd(24)
      .slice(0, 60)}${2 + len > 8 ? '…' : ''} TLV tag ${tag} (${names[tag]}), len ${len}`,
  );
  p += 2 + len;
}
out.push(`${fmt(end, end + 4).padEnd(24)} CRC-32 over the ${end} bytes above`);
out.push('```');

const text = fs.readFileSync(file, 'utf8');
const BEGIN = '<!-- BEGIN GENERATED (npm run docs:protocols) -->';
const END = '<!-- END GENERATED -->';
const a = text.indexOf(BEGIN);
const b = text.indexOf(END);
if (a < 0 || b < 0) throw new Error('markers not found in docs/PROTOCOLS.md');
fs.writeFileSync(
  file,
  `${text.slice(0, a + BEGIN.length)}\n\n${out.join('\n')}\n\n${text.slice(b)}`,
);
console.log('docs/PROTOCOLS.md tables regenerated');
