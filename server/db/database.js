/**
 * database.js — opens the SQLite database through a tiny driver-neutral adapter.
 *
 * Layer: Application (persistence). Why an adapter: `better-sqlite3` is fastest but is a native
 * addon; if it fails to build on a laptop we fall back to Node's built-in `node:sqlite`
 * (Node ≥ 22.5), so `npm install && npm start` always works. Both drivers are synchronous,
 * which is exactly what we want: a SEND is persisted *before* the ACK is written, and Node's
 * single thread + synchronous commit means seq assignment can never race.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { migrate } from './migrate.js';

const require = createRequire(import.meta.url);

/**
 * @typedef {object} Statement
 * @property {(...params: any[]) => {changes: number, lastInsertRowid: number|bigint}} run
 * @property {(...params: any[]) => any} get
 * @property {(...params: any[]) => any[]} all
 *
 * @typedef {object} Database
 * @property {(sql: string) => Statement} prepare   cached prepared statement
 * @property {(sql: string) => void} exec
 * @property {<T>(fn: () => T) => T} transaction      run fn atomically (BEGIN IMMEDIATE … COMMIT)
 * @property {() => void} close
 * @property {string} driver
 * @property {string} file
 */

function openDriver(file, preferred) {
  if (preferred !== 'node:sqlite') {
    try {
      const BetterSqlite3 = require('better-sqlite3');
      return { raw: new BetterSqlite3(file), driver: 'better-sqlite3' };
    } catch {
      // native addon missing or not built for this Node version → fall through
    }
  }
  const { DatabaseSync } = require('node:sqlite');
  return { raw: new DatabaseSync(file), driver: 'node:sqlite' };
}

/**
 * Open (and migrate) the database.
 * @param {string} file path, or ':memory:'
 * @param {{driver?: string}} [opts] force a driver (tests use this to cover both)
 * @returns {Database}
 */
export function openDatabase(file, opts = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const { raw, driver } = openDriver(file, opts.driver || process.env.DB_DRIVER);

  const cache = new Map();
  let depth = 0;

  /** @type {Database} */
  const db = {
    driver,
    file,
    prepare(sql) {
      let st = cache.get(sql);
      if (!st) {
        st = raw.prepare(sql);
        cache.set(sql, st);
      }
      return st;
    },
    exec(sql) {
      raw.exec(sql);
    },
    // Hand-rolled so both drivers behave identically; nesting is flattened.
    transaction(fn) {
      if (depth > 0) return fn();
      raw.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {}
        throw err;
      } finally {
        depth--;
      }
    },
    close() {
      cache.clear();
      raw.close();
    },
  };

  // WAL: readers don't block the writer and each commit is one sequential append → fast,
  // crash-safe durability. synchronous=NORMAL is the recommended pairing with WAL.
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}
