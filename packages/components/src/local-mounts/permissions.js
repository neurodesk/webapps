// Permission checks, directory existence probes, advisory git-annex detection,
// and origin-wide exclusive export locking via the Web Locks API.

import { ORIGIN_EXPORT_LOCK_NAME } from './schema.js';

const inProcessQueues = new Map();

export function serializeInProcess(key, fn) {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.then(() => {}, () => {}).finally(() => {
    if (inProcessQueues.get(key) === tail) inProcessQueues.delete(key);
  });
  inProcessQueues.set(key, tail);
  return run;
}

export function isPermissionError(error) {
  const name = error?.name || '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}

export function isNotFoundError(error) {
  const name = error?.name || '';
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

export function isUserActivationSecurityError(error) {
  return error?.name === 'SecurityError';
}

export async function queryHandlePermission(handle, mode = 'read') {
  if (!handle || typeof handle.queryPermission !== 'function') return 'granted';
  try {
    return await handle.queryPermission({ mode });
  } catch {
    return 'prompt';
  }
}

/**
 * Requests permission on a directory handle. Must be invoked synchronously inside
 * a trusted user gesture (before any unrelated await) so Chromium activation holds.
 */
export async function requestHandlePermission(handle, mode = 'read', label = 'folder') {
  if (!handle) throw new Error(`Folder "${label}" is not available.`);
  if (typeof handle.requestPermission === 'function') {
    const state = await handle.requestPermission({ mode });
    if (state !== 'granted') {
      const action = mode === 'readwrite' ? 'write' : 'read';
      throw new DOMException(
        `Browser did not grant ${action} permission for "${label}".`,
        'NotAllowedError',
      );
    }
    return state;
  }
  const current = await queryHandlePermission(handle, mode);
  if (current !== 'granted') {
    throw new DOMException(
      `Browser does not support requesting permission for "${label}".`,
      'NotAllowedError',
    );
  }
  return current;
}

/**
 * Probes whether a granted directory handle still resolves on disk.
 */
export async function probeDirectoryExists(handle) {
  try {
    if (typeof handle.keys === 'function') {
      const iter = handle.keys();
      await iter.next();
    } else if (typeof handle.values === 'function') {
      const iter = handle.values();
      await iter.next();
    } else if (typeof handle.entries === 'function') {
      const iter = handle.entries();
      await iter.next();
    }
    return { ok: true };
  } catch (error) {
    if (isNotFoundError(error)) {
      return { ok: false, state: 'unavailable', reason: 'Folder was moved or removed on disk.' };
    }
    if (isPermissionError(error)) {
      return { ok: false, state: 'needs-permission', reason: 'Permission expired. Click Reconnect.' };
    }
    return {
      ok: false,
      state: 'unavailable',
      reason: `Folder is unavailable (${error?.message ?? String(error)}).`,
    };
  }
}

/**
 * Advisory probe for .git/annex (DataLad / git-annex repositories).
 * Browser FSAA cannot traverse git-annex symlinks reliably, so we surface a warning.
 */
export async function detectGitAnnex(source) {
  if (!source) return false;
  if (typeof source.hasPath === 'function') {
    return Boolean(source.hasPath('.git/annex'));
  }
  if (typeof source.getDirectoryHandle === 'function') {
    try {
      const gitDir = await source.getDirectoryHandle('.git');
      await gitDir.getDirectoryHandle('annex');
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Runs `fn` while holding the origin-wide exclusive export lock (Web Locks API +
 * in-process queue). Coordinates all cooperating tabs and direct writers on this
 * catalogue origin through write, commit, abort, and cleanup.
 */
export async function withOriginExportLock(fn, { lockName = ORIGIN_EXPORT_LOCK_NAME, signal } = {}) {
  signal?.throwIfAborted?.();
  return await serializeInProcess(lockName, async () => {
    signal?.throwIfAborted?.();
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
      let entered = false;
      try {
        const options = signal ? { mode: 'exclusive', signal } : { mode: 'exclusive' };
        return await locks.request(lockName, options, async () => {
          entered = true;
          signal?.throwIfAborted?.();
          return await fn();
        });
      } catch (error) {
        if (entered || error?.name === 'AbortError') throw error;
        // Web Locks unavailable in this context: run under the in-process queue.
      }
    }
    return await fn();
  });
}

/**
 * Acquires an operation-scoped origin-wide exclusive export lock and returns an
 * idempotent release function. Used by streaming writers (e.g. OME-Zarr converter,
 * SamSrf batch, DICOM export) that span multiple async steps.
 */
export async function acquireOriginExportLock({ lockName = ORIGIN_EXPORT_LOCK_NAME, signal } = {}) {
  signal?.throwIfAborted?.();
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request === 'function') {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let released = false;
      let releaseFn = () => {};
      const options = signal ? { mode: 'exclusive', signal } : { mode: 'exclusive' };
      locks.request(lockName, options, () => new Promise((done) => {
        releaseFn = () => {
          if (released) return;
          released = true;
          done();
        };
        if (!settled) {
          settled = true;
          resolve(releaseFn);
        } else {
          releaseFn();
        }
      })).catch((error) => {
        if (!settled) {
          settled = true;
          if (error?.name === 'AbortError') {
            reject(error);
          } else {
            // Fall back to in-process lock if Web Locks is restricted.
            acquireInProcessLock(lockName).then(resolve, reject);
          }
        }
      });
    });
  }
  return await acquireInProcessLock(lockName);
}

function acquireInProcessLock(lockName) {
  let release = () => {};
  const prev = inProcessQueues.get(lockName) ?? Promise.resolve();
  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  const tail = prev.catch(() => {}).then(() => gate).finally(() => {
    if (inProcessQueues.get(lockName) === tail) inProcessQueues.delete(lockName);
  });
  inProcessQueues.set(lockName, tail);
  return prev.catch(() => {}).then(() => {
    let released = false;
    release = () => {
      if (released) return;
      released = true;
      gateResolve();
    };
    return release;
  });
}
