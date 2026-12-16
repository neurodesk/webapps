// Raw IndexedDB persistence for File System Access API FileSystemDirectoryHandle
// records, with cross-tab Web Lock serialization, opaque BroadcastChannel
// invalidation notices, and an in-memory fallback store for tests or restricted
// contexts.

import {
  MOUNT_HANDLES_CHANNEL_NAME,
  MOUNT_HANDLES_DB_NAME,
  MOUNT_HANDLES_DB_VERSION,
  MOUNT_HANDLES_STORE_NAME,
  upgradeMountHandleDb,
} from './schema.js';
import { serializeInProcess } from './permissions.js';

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mnt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function handlesMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (typeof a.isSameEntry === 'function') {
    try {
      if (await a.isSameEntry(b)) return true;
    } catch {
      // Try the reverse direction below.
    }
  }
  if (typeof b.isSameEntry === 'function') {
    try {
      if (await b.isSameEntry(a)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function sortRecords(records) {
  return records.sort((a, b) => (b.lastMountedAt - a.lastMountedAt) || a.alias.localeCompare(b.alias));
}

function isValidRecord(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return (
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    typeof raw.alias === 'string' &&
    typeof raw.label === 'string' &&
    Boolean(raw.handle && typeof raw.handle === 'object') &&
    typeof raw.savedAt === 'number' &&
    typeof raw.lastMountedAt === 'number'
  );
}

function normalizeRecord(raw) {
  return {
    id: raw.id,
    alias: raw.alias,
    label: raw.label,
    handle: raw.handle,
    savedAt: raw.savedAt,
    lastMountedAt: raw.lastMountedAt,
    unmounted: Boolean(raw.unmounted),
  };
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed.'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new DOMException('IndexedDB transaction aborted.', 'AbortError'));
  });
}

async function withDbLock(dbName, fn) {
  return await serializeInProcess(`db:${dbName}`, async () => {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
      let entered = false;
      try {
        return await locks.request(`neurodesk-local-mounts-db:${dbName}`, { mode: 'exclusive' }, async () => {
          entered = true;
          return await fn();
        });
      } catch (error) {
        if (entered) throw error;
      }
    }
    return await fn();
  });
}

export class MemoryMountHandleStore {
  constructor() {
    this.persistent = false;
    this.records = new Map();
    this.listeners = new Set();
  }

  async list() {
    return sortRecords([...this.records.values()].map(normalizeRecord));
  }

  async get(id) {
    const rec = this.records.get(id);
    return rec ? normalizeRecord(rec) : undefined;
  }

  async upsert(input) {
    return await serializeInProcess('mem-handle-store', async () => {
      const now = Date.now();
      let matched = input.existingId ? this.records.get(input.existingId) : undefined;
      if (input.requireExisting && !matched) {
        throw new Error('Remembered local folder was forgotten.');
      }
      if (!matched) {
        for (const existing of this.records.values()) {
          if (await handlesMatch(existing.handle, input.handle)) {
            matched = existing;
            break;
          }
        }
      }
      const next = normalizeRecord({
        id: matched?.id ?? input.existingId ?? generateId(),
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: matched?.savedAt ?? now,
        lastMountedAt: now,
        unmounted: input.unmounted ?? false,
      });
      this.records.set(next.id, next);
      return normalizeRecord(next);
    });
  }

  async setUnmounted(id, unmounted) {
    return await serializeInProcess('mem-handle-store', async () => {
      const existing = this.records.get(id);
      if (!existing) return undefined;
      const next = normalizeRecord({ ...existing, unmounted: Boolean(unmounted) });
      this.records.set(id, next);
      return normalizeRecord(next);
    });
  }

  async remove(id) {
    await serializeInProcess('mem-handle-store', async () => {
      this.records.delete(id);
    });
  }

  onExternalChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    this.listeners.clear();
    this.records.clear();
  }
}

export class IdbMountHandleStore {
  constructor(dbName = MOUNT_HANDLES_DB_NAME) {
    this.dbName = dbName;
    this.tabId = generateId();
    this.listeners = new Set();
    this.dbPromise = undefined;
    this.channel = undefined;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(MOUNT_HANDLES_CHANNEL_NAME);
        this.channel.onmessage = (event) => {
          const data = event.data;
          if (!data || data.sender === this.tabId || data.dbName !== this.dbName) return;
          for (const listener of [...this.listeners]) {
            try {
              listener();
            } catch {
              // Isolate listener errors.
            }
          }
        };
      } catch {
        this.channel = undefined;
      }
    }
  }

  get persistent() {
    return typeof indexedDB !== 'undefined';
  }

  #notifyPeers() {
    try {
      // Broadcast opaque invalidation metadata only — never folder names or paths.
      this.channel?.postMessage({ sender: this.tabId, dbName: this.dbName, ts: Date.now() });
    } catch {
      // Ignore broadcast errors when channel is closed or restricted.
    }
  }

  #openDb() {
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        let settled = false;
        let req;
        try {
          req = indexedDB.open(this.dbName, MOUNT_HANDLES_DB_VERSION);
        } catch (error) {
          reject(error);
          return;
        }
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error('Timed out opening local mounts storage.'));
          }
        }, 5000);
        req.onupgradeneeded = () => {
          upgradeMountHandleDb(req.result);
        };
        req.onblocked = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error('Local mounts storage is blocked by another tab.'));
          }
        };
        req.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(req.error ?? new Error('Failed to open local mounts storage.'));
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = undefined;
          };
          db.onclose = () => {
            this.dbPromise = undefined;
          };
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(db);
          } else {
            db.close();
          }
        };
      }).catch((error) => {
        this.dbPromise = undefined;
        throw error;
      });
    }
    return this.dbPromise;
  }

  async #readAll() {
    const db = await this.#openDb();
    const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readonly');
    const raw = await requestToPromise(tx.objectStore(MOUNT_HANDLES_STORE_NAME).getAll());
    await txDone(tx);
    return raw.filter(isValidRecord).map(normalizeRecord);
  }

  async list() {
    return sortRecords(await this.#readAll());
  }

  async get(id) {
    const db = await this.#openDb();
    const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readonly');
    const raw = await requestToPromise(tx.objectStore(MOUNT_HANDLES_STORE_NAME).get(id));
    await txDone(tx);
    return isValidRecord(raw) ? normalizeRecord(raw) : undefined;
  }

  async upsert(input) {
    return await withDbLock(this.dbName, async () => {
      // Perform async isSameEntry deduplication OUTSIDE any open IDB transaction
      // so awaiting FSAA handles never auto-commits the transaction.
      const existingRecords = await this.#readAll();
      const now = Date.now();
      let matched = input.existingId
        ? existingRecords.find((rec) => rec.id === input.existingId)
        : undefined;
      if (input.requireExisting && !matched) {
        throw new Error('Remembered local folder was forgotten.');
      }
      if (!matched) {
        for (const existing of existingRecords) {
          if (await handlesMatch(existing.handle, input.handle)) {
            matched = existing;
            break;
          }
        }
      }
      const next = normalizeRecord({
        id: matched?.id ?? input.existingId ?? generateId(),
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: matched?.savedAt ?? now,
        lastMountedAt: now,
        unmounted: input.unmounted ?? false,
      });
      const db = await this.#openDb();
      const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readwrite');
      tx.objectStore(MOUNT_HANDLES_STORE_NAME).put(next);
      await txDone(tx);
      this.#notifyPeers();
      return normalizeRecord(next);
    });
  }

  async setUnmounted(id, unmounted) {
    return await withDbLock(this.dbName, async () => {
      const db = await this.#openDb();
      const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(MOUNT_HANDLES_STORE_NAME);
      const raw = await requestToPromise(store.get(id));
      if (!isValidRecord(raw)) {
        await txDone(tx);
        return undefined;
      }
      const next = normalizeRecord({ ...raw, unmounted: Boolean(unmounted) });
      store.put(next);
      await txDone(tx);
      this.#notifyPeers();
      return normalizeRecord(next);
    });
  }

  async remove(id) {
    await withDbLock(this.dbName, async () => {
      const db = await this.#openDb();
      const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readwrite');
      tx.objectStore(MOUNT_HANDLES_STORE_NAME).delete(id);
      await txDone(tx);
      this.#notifyPeers();
    });
  }

  onExternalChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    this.listeners.clear();
    try {
      this.channel?.close();
    } catch {
      // Ignore close errors.
    }
    this.channel = undefined;
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    if (pending) {
      pending.then((db) => db.close()).catch(() => {});
    }
  }
}

export function createDefaultMountHandleStore(dbName = MOUNT_HANDLES_DB_NAME) {
  if (typeof indexedDB === 'undefined') return new MemoryMountHandleStore();
  return new IdbMountHandleStore(dbName);
}
