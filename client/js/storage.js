/**
 * storage.js — persistent client storage (IndexedDB), one database per logged-in user.
 *
 * Layer: Application (client reliability). Why: the outbox must survive a page reload or the
 * browser killing the tab, otherwise "sent while offline" messages would be lost; the message
 * cache + sync cursors let the chat render instantly offline and resume sync exactly where it
 * stopped. Object stores:
 *   outbox   (key clientMsgId)  messages not yet ACKed by the server
 *   messages (key serverMsgId)  confirmed messages, indexed by conversationId
 *   meta     (key "key")        sync cursors, settings, …
 * If IndexedDB is unavailable (some private-browsing modes) we fall back to memory so the app
 * still works for the session.
 */

const STORES = ['outbox', 'messages', 'meta'];

function promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

class IdbStore {
  constructor(db) {
    this.db = db;
  }
  tx(store, mode = 'readonly') {
    return this.db.transaction(store, mode).objectStore(store);
  }
  getAll(store) {
    return promisify(this.tx(store).getAll());
  }
  get(store, key) {
    return promisify(this.tx(store).get(key));
  }
  put(store, value) {
    return promisify(this.tx(store, 'readwrite').put(value));
  }
  /** Put many values in one transaction (sync pages). */
  putMany(store, values) {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction(store, 'readwrite');
      const os = t.objectStore(store);
      for (const v of values) os.put(v);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  }
  delete(store, key) {
    return promisify(this.tx(store, 'readwrite').delete(key));
  }
  close() {
    this.db.close();
  }
}

class MemoryStore {
  constructor() {
    this.data = Object.fromEntries(STORES.map((s) => [s, new Map()]));
    this.keys = { outbox: 'clientMsgId', messages: 'serverMsgId', meta: 'key' };
  }
  async getAll(store) {
    return [...this.data[store].values()];
  }
  async get(store, key) {
    return this.data[store].get(key);
  }
  async put(store, value) {
    this.data[store].set(value[this.keys[store]], value);
  }
  async putMany(store, values) {
    for (const v of values) await this.put(store, v);
  }
  async delete(store, key) {
    this.data[store].delete(key);
  }
  close() {}
}

const dbName = (userId) => `csen503-chat-u${userId}`;

/**
 * Open the storage for one user.
 * @param {number} userId
 * @returns {Promise<IdbStore|MemoryStore>}
 */
export async function openStorage(userId) {
  try {
    const req = indexedDB.open(dbName(userId), 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('outbox', { keyPath: 'clientMsgId' });
      const m = db.createObjectStore('messages', { keyPath: 'serverMsgId' });
      m.createIndex('conversationId', 'conversationId');
      db.createObjectStore('meta', { keyPath: 'key' });
    };
    return new IdbStore(await promisify(req));
  } catch (err) {
    console.warn('IndexedDB unavailable, using memory storage:', err);
    return new MemoryStore();
  }
}

/** Delete a user's local data (logout / server was reset). */
export function deleteStorage(userId) {
  try {
    indexedDB.deleteDatabase(dbName(userId));
  } catch {}
}
