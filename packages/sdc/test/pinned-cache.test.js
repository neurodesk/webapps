import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cachePinnedFile, sha256 } from '../src/syn/pinned-cache.js';

const bytes = new TextEncoder().encode('pinned content');

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sdc-pinned-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('two runs that cache the same file at once both succeed and leave one copy', async (t) => {
  const cache = join(await temporaryDirectory(t), 'prior');
  const path = join(cache, 'fmap_atlas.nii.gz');
  await Promise.all([cachePinnedFile(path, bytes, sha256(bytes)), cachePinnedFile(path, bytes, sha256(bytes))]);
  assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
  assert.deepEqual(await readdir(cache), ['fmap_atlas.nii.gz']);
});

test('a file that cannot be cached is reported and leaves no partial file', async (t) => {
  const cache = await temporaryDirectory(t);
  const path = join(cache, 'fmap_atlas.nii.gz');
  // A directory in the file's place refuses the rename and holds no pinned bytes.
  await mkdir(join(path, 'blocker'), { recursive: true });
  await assert.rejects(cachePinnedFile(path, bytes, sha256(bytes)), { syscall: 'rename' });
  assert.deepEqual(await readdir(cache), ['fmap_atlas.nii.gz']);
});
