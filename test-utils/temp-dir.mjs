import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Run `fn(dir)` with a fresh temporary directory under `tmpdir()` and always
 * remove it afterwards.
 * @template T
 * @param {string} prefix
 * @param {(dir: string) => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Create a temporary directory whose removal is registered with a `node:test`
 * context `t`.
 * @param {{ after: (fn: () => Promise<void> | void) => void }} t
 * @param {string} prefix
 * @returns {Promise<string>}
 */
export async function testTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Synchronous variant of `testTempDir`.
 * @param {{ after: (fn: () => void) => void }} t
 * @param {string} prefix
 * @returns {string}
 */
export function testTempDirSync(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
