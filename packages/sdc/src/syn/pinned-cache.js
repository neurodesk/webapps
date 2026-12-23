// SPDX-License-Identifier: Apache-2.0
// The command line's cache of pinned downloads (the SyN-SDC prior and the Synb0-DisCo files).
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Writes `bytes`, already verified against `expected`, to `path` in one step. Two runs may cache the
 * same file at once, so each stages its own partial file.
 */
export async function cachePinnedFile(path, bytes, expected) {
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes, { flag: 'wx' });
    await rename(partial, path);
  } catch (error) {
    // Windows can refuse a rename onto a file another run is caching at the same moment.
    const winner = await readFile(path).catch(() => null);
    if (!winner || sha256(winner) !== expected) throw error;
  } finally {
    await rm(partial, { force: true });
  }
}
