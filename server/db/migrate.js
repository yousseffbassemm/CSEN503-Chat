/**
 * migrate.js — creates/upgrades the schema, tracked with SQLite's `PRAGMA user_version`.
 *
 * Layer: Application (persistence). Version 1 = schema.sql. Future changes append a new
 * entry to MIGRATIONS so existing demo databases upgrade in place instead of being wiped.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Ordered list of migrations; index + 1 = resulting user_version. */
const MIGRATIONS = [() => fs.readFileSync(path.join(here, 'schema.sql'), 'utf8')];

/** Apply every migration newer than the database's user_version. */
export function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]());
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}
