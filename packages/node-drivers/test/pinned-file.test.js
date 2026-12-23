import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pinnedFile, sha256 } from '../validation/cases.mjs';

// node --test runs the test files in parallel, and two of them read the same MindGrab input.
test('two callers that download the same pinned file at once both get it and leave one cached copy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pinned-file-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = new TextEncoder().encode('pinned content');
  const file = { name: 'input.nii.gz', url: 'https://example.invalid/input.nii.gz', sha256: sha256(content) };

  // No download finishes until both callers have missed the cache and started their own.
  const callers = 2;
  const allStarted = Promise.withResolvers();
  const download = t.mock.method(globalThis, 'fetch', async () => {
    if (download.mock.callCount() + 1 === callers) allStarted.resolve();
    await allStarted.promise;
    return new Response(content);
  });

  const results = await Promise.all([pinnedFile(file, directory), pinnedFile(file, directory)]);
  for (const bytes of results) assert.deepEqual(new Uint8Array(bytes), content);
  assert.deepEqual(await readdir(join(directory, file.sha256)), [file.name]);

  assert.deepEqual(new Uint8Array(await pinnedFile(file, directory)), content);
  assert.equal(download.mock.callCount(), callers, 'the cached copy is reused');
});
