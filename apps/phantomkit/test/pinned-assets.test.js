import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPinnedBytes } from '../src/workers/pinned-assets.js';

test('fetchPinnedBytes retries a transient HTTP 503 and caches only successful downloads', async () => {
  const url = 'https://raw.githubusercontent.com/example/phantom/abc/PET_Mask.nii.gz';
  const payload = new Uint8Array([31, 139, 8, 0, 42]);
  const cache = new Map();
  let calls = 0;

  const stubFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('Service Unavailable', { status: 503 });
    }
    return new Response(payload, { status: 200 });
  };

  const bytes = await fetchPinnedBytes(url, 'PET foreground mask', {
    cache,
    fetch: stubFetch,
    baseDelay: 1,
    maxDelay: 5,
  });
  assert.equal(calls, 2);
  assert.deepEqual(bytes, payload);
  assert.equal(cache.get(url), bytes);

  // Subsequent request hits cache without calling fetch again.
  const cached = await fetchPinnedBytes(url, 'PET foreground mask', {
    cache,
    fetch: stubFetch,
    baseDelay: 1,
    maxDelay: 5,
  });
  assert.equal(calls, 2);
  assert.equal(cached, bytes);
});

test('fetchPinnedBytes surfaces the HTTP status after exhausting retries and does not cache failed responses', async () => {
  const url = 'https://raw.githubusercontent.com/example/phantom/abc/PET_Mask.nii.gz';
  const cache = new Map();
  let failCalls = 0;

  await assert.rejects(
    () =>
      fetchPinnedBytes(url, 'PET foreground mask', {
        cache,
        fetch: async () => {
          failCalls += 1;
          return new Response('Service Unavailable', { status: 503 });
        },
        retries: 2,
        baseDelay: 1,
        maxDelay: 5,
      }),
    { message: 'Failed to fetch PET foreground mask (HTTP 503).' },
  );
  assert.equal(failCalls, 3);
  assert.equal(cache.has(url), false);

  // A later call recovers because the failed download was not cached.
  const payload = new Uint8Array([1, 2, 3]);
  const recovered = await fetchPinnedBytes(url, 'PET foreground mask', {
    cache,
    fetch: async () => new Response(payload, { status: 200 }),
    baseDelay: 1,
  });
  assert.deepEqual(recovered, payload);
  assert.equal(cache.has(url), true);
});
