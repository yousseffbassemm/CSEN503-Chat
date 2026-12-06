#!/usr/bin/env node
/**
 * reset-db.js — deletes the SQLite database (and its WAL/SHM files) for a clean demo.
 * Usage: npm run reset-db   (stop the server first)
 */
import fs from 'node:fs';
import { loadConfig } from '../server/config.js';

const { dbPath } = loadConfig();
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
  if (fs.existsSync(f)) {
    fs.rmSync(f);
    console.log(`deleted ${f}`);
  }
}
console.log('Database reset. Run "npm run seed" to recreate the demo accounts.');
