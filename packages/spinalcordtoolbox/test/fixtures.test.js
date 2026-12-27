import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { pinnedFile } from '../validation/fixtures.mjs';

test('a rate-limited SCT fixture is retried, verified and reused offline', async t => {
  const bytes = Buffer.from(randomUUID());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = { url: 'https://example.invalid/input.nii.gz', sha256 };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } }));
  const path = await pinnedFile(file);
  t.after(() => rm(path, { force: true }));
  assert.deepEqual(await readFile(path), bytes);
  assert.equal(await pinnedFile(file), path);
  assert.equal(fetch.mock.callCount(), 2);
});
