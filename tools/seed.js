#!/usr/bin/env node
/**
 * seed.js — creates the demo accounts and a team group so the 5-minute demo starts instantly.
 *
 * Usage: npm run seed            (uses DB_PATH or data/chat.db; safe to run repeatedly)
 * Accounts: alice, bob, carol, dave — password "demo1234" (override with SEED_PASSWORD).
 * Rename the accounts to the team members' names via SEED_USERS="omar,salma,youssef,nour".
 */
import bcrypt from 'bcryptjs';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db/database.js';
import { createMessageStore } from '../server/core/messageStore.js';

const config = loadConfig();
const db = openDatabase(config.dbPath);
const store = createMessageStore(db);
const password = process.env.SEED_PASSWORD || 'demo1234';
const names = (process.env.SEED_USERS || 'alice,bob,carol,dave')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ids = [];
for (const name of names) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(name);
  if (existing) {
    ids.push(existing.id);
    console.log(`  user ${name} already exists (id ${existing.id})`);
    continue;
  }
  const { lastInsertRowid } = db
    .prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run(name, bcrypt.hashSync(password, config.bcryptRounds), Date.now());
  ids.push(Number(lastInsertRowid));
  console.log(`  created user ${name} (id ${lastInsertRowid})`);
}

const groupName = process.env.SEED_GROUP || 'CSEN503 Team';
const group = db
  .prepare("SELECT id FROM conversations WHERE kind = 'group' AND name = ?")
  .get(groupName);
if (!group && ids.length > 1) {
  const gid = store.createGroup(groupName, ids[0], ids.slice(1));
  store.appendMessage({
    conversationId: gid,
    senderId: 0,
    clientMsgId: `sys-seed-${gid}`,
    kind: 'system',
    body: `${names[0]} created the group "${groupName}"`,
    clientTs: Date.now(),
  });
  console.log(`  created group "${groupName}" (id ${gid}) with ${names.join(', ')}`);
}
db.close();
console.log(
  `Seeded ${config.dbPath}. Log in with any of [${names.join(', ')}] / password "${password}".`,
);
