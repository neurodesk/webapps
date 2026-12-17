// Schema constants and lightweight probe for remembered local folder handles.
// Kept dependency-free so cold sessions with zero saved folders avoid loading
// the full mount manager or dialog code.

export const MOUNT_HANDLES_DB_NAME = 'neurodesk-local-mounts';
export const MOUNT_HANDLES_DB_VERSION = 1;
export const MOUNT_HANDLES_STORE_NAME = 'handles';
export const MOUNT_HANDLES_CHANNEL_NAME = 'neurodesk-local-mounts-sync';
export const ORIGIN_EXPORT_LOCK_NAME = 'neurodesk-local-mounts-export';

export function upgradeMountHandleDb(db) {
  if (!db.objectStoreNames.contains(MOUNT_HANDLES_STORE_NAME)) {
    db.createObjectStore(MOUNT_HANDLES_STORE_NAME, { keyPath: 'id' });
  }
}

/**
 * Returns the page's declared local-mounts policy ('enabled' or 'disabled').
 * Enforced by the shell, example-selector, and result-list save controls.
 */
export function localMountsPolicy(doc = globalThis.document) {
  if (!doc) return 'enabled';
  const rootPolicy = doc.documentElement?.getAttribute?.('data-neurodesk-local-mounts');
  if (rootPolicy === 'disabled') return 'disabled';
  const shellPolicy = doc.querySelector?.('script[data-neurodesk-app-shell]')?.dataset?.localMounts;
  if (shellPolicy === 'disabled') return 'disabled';
  return 'enabled';
}

/**
 * Lightweight probe checking whether IndexedDB already contains at least one
 * saved folder handle without creating an empty database on cold profiles.
 */
export async function hasSavedMountHandles(dbName = MOUNT_HANDLES_DB_NAME) {
  if (typeof indexedDB === 'undefined') return false;
  if (typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      if (!dbs.some((entry) => entry?.name === dbName)) return false;
    } catch {
      // Fall through and open directly when enumeration is restricted.
    }
  }
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = indexedDB.open(dbName, MOUNT_HANDLES_DB_VERSION);
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => finish(false), 3000);
    req.onupgradeneeded = () => {
      upgradeMountHandleDb(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      finish(false);
    };
    req.onblocked = () => {
      clearTimeout(timer);
      finish(false);
    };
    req.onsuccess = () => {
      const db = req.result;
      try {
        if (!db.objectStoreNames.contains(MOUNT_HANDLES_STORE_NAME)) {
          clearTimeout(timer);
          db.close();
          finish(false);
          return;
        }
        const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, 'readonly');
        const countReq = tx.objectStore(MOUNT_HANDLES_STORE_NAME).count();
        countReq.onsuccess = () => {
          clearTimeout(timer);
          db.close();
          finish(Number(countReq.result) > 0);
        };
        countReq.onerror = () => {
          clearTimeout(timer);
          db.close();
          finish(false);
        };
      } catch {
        clearTimeout(timer);
        db.close();
        finish(false);
      }
    };
  });
}
