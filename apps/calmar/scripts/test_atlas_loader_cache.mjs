#!/usr/bin/env node --no-warnings
// Phase 33 audit follow-up: regression test for the Phase 4 Cache Storage
// silent-fail bug.
//
// History: when the FC pack first landed, the cacheKey was passed as
// the *entire* Request to Cache.put (e.g. 'yeo7-fc-pack-adhd200-n30-v1').
// Chromium silently rejected the put because the string parsed as a
// URL scheme rather than a normal URL — the put failed but the function
// kept going, and the user's "cache" was always empty. Every page load
// re-fetched 30 MB of FC pack from Hugging Face.
//
// The fix: fold cacheKey into the URL fragment ('${url}#${cacheKey}'),
// which is a valid URL and gets stored properly. This test asserts the
// fix is in place by inspecting what cacheUrl the helper passes to
// cache.put / cache.match.

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { decodeNiftiBuffer, fetchCacheFirst, loadConnectomeChannelsFromManifest } =
  await import(pathToFileURL(path.join(ROOT, 'web/js/modules/atlas-loader.js')).href);

// Recording fake Cache that captures every put/match argument.
function makeFakeCache(initial = []) {
  const store = new Map(initial);   // urlKey -> ArrayBuffer
  const calls = { match: [], put: [] };
  return {
    calls,
    async match(req) {
      calls.match.push(req);
      const buf = store.get(req);
      if (!buf) return undefined;
      return {
        async arrayBuffer() { return buf; }
      };
    },
    async put(req, response) {
      calls.put.push(req);
      const buf = await response.arrayBuffer();
      store.set(req, buf);
    }
  };
}

const ORIG_FETCH = globalThis.fetch;

function stubFetch(payload) {
  globalThis.fetch = async (url) => ({
    ok: true,
    arrayBuffer: async () => payload,
    clone() {
      return {
        async arrayBuffer() { return payload; }
      };
    }
  });
}

function restoreFetch() { globalThis.fetch = ORIG_FETCH; }

// ---- Test 1: cacheKey is folded into the URL as a fragment ----
{
  const url = 'https://example.com/asset.bin';
  const cacheKey = 'yeo7-fc-pack-adhd200-n30-v1';
  const expectedCacheUrl = `${url}#${encodeURIComponent(cacheKey)}`;
  const cache = makeFakeCache();
  const payload = new Uint8Array([1, 2, 3, 4]).buffer;
  stubFetch(payload);
  try {
    const buf = await fetchCacheFirst(url, cacheKey, cache);
    assert.equal(buf.byteLength, 4, 'payload round-trip');
    // The match attempt + the put MUST use the URL+fragment form, NOT
    // the bare cacheKey (which Chromium would reject).
    assert.deepEqual(cache.calls.match, [expectedCacheUrl],
      `match must use URL#cacheKey (regression: bare cacheKey would crash Cache.put)`);
    assert.deepEqual(cache.calls.put, [expectedCacheUrl],
      `put must use URL#cacheKey`);
    // Critically: the bare cacheKey must NEVER appear as a key.
    assert.ok(!cache.calls.match.includes(cacheKey),
      'bare cacheKey must not be passed to Cache.match');
    assert.ok(!cache.calls.put.includes(cacheKey),
      'bare cacheKey must not be passed to Cache.put');
  } finally { restoreFetch(); }
}

// ---- Test 2: warm cache short-circuits the fetch ----
{
  const url = 'https://example.com/cached.bin';
  const cacheKey = 'cached-key-v1';
  const cacheUrl = `${url}#${encodeURIComponent(cacheKey)}`;
  const warmPayload = new Uint8Array([9, 8, 7]).buffer;
  const cache = makeFakeCache([[cacheUrl, warmPayload]]);
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; throw new Error('should not fetch'); };
  try {
    const buf = await fetchCacheFirst(url, cacheKey, cache);
    assert.equal(fetchCalled, false,
      'a cache hit must NOT trigger a network fetch');
    const u8 = new Uint8Array(buf);
    assert.deepEqual(Array.from(u8), [9, 8, 7], 'warm cache returns the stored bytes');
  } finally { restoreFetch(); }
}

// ---- Test 3: cacheKey omitted -> raw URL is used as cache key ----
{
  const url = 'https://example.com/no-key.bin';
  const cache = makeFakeCache();
  stubFetch(new Uint8Array([0]).buffer);
  try {
    await fetchCacheFirst(url, null, cache);
    assert.deepEqual(cache.calls.put, [url],
      'omitted cacheKey -> bare URL (no fragment)');
  } finally { restoreFetch(); }
}

// ---- Test 4: cache.put failure is non-fatal (network response still returned) ----
{
  const url = 'https://example.com/put-fails.bin';
  const cacheKey = 'k';
  const payload = new Uint8Array([42]).buffer;
  const cache = {
    calls: { match: [], put: [] },
    async match() { this.calls.match.push('m'); return undefined; },
    async put() { throw new Error('synthetic put failure'); }
  };
  stubFetch(payload);
  try {
    const buf = await fetchCacheFirst(url, cacheKey, cache);
    const u8 = new Uint8Array(buf);
    assert.deepEqual(Array.from(u8), [42],
      'fetchCacheFirst must return the network bytes even when cache.put throws');
  } finally { restoreFetch(); }
}

// ---- Test 5: HTTP error surfaces as a thrown error (no silent empty buffer) ----
{
  const url = 'https://example.com/404.bin';
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    await assert.rejects(
      () => fetchCacheFirst(url, 'k', makeFakeCache()),
      /HTTP 404/,
      'a 404 must surface as a thrown Error, not return empty bytes'
    );
  } finally { restoreFetch(); }
}

// ---- Test 6: no cache passed -> still fetches and returns ----
{
  const payload = new Uint8Array([100, 200]).buffer;
  stubFetch(payload);
  try {
    const buf = await fetchCacheFirst('https://example.com/nocache.bin', null, null);
    assert.equal(buf.byteLength, 2, 'payload returned without a cache');
  } finally { restoreFetch(); }
}

// ---- Test 7: Phase 37 — onProgress callback fires during streaming download ----
// fetchCacheFirst opts into the streaming-tee path when an onProgress
// callback is provided AND the response body is a ReadableStream. Stub
// a streaming response with two chunks to verify both progress updates
// land + the final buffer is correctly assembled.
{
  const chunks = [
    new Uint8Array([1, 2, 3, 4]),
    new Uint8Array([5, 6, 7, 8, 9])
  ];
  const totalBytes = 9;
  const url = 'https://example.com/streamed.bin';
  globalThis.fetch = async () => {
    let i = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      }
    });
    return {
      ok: true,
      status: 200, statusText: 'OK',
      headers: { get: (k) => k.toLowerCase() === 'content-length' ? String(totalBytes) : null },
      body: stream
    };
  };
  const cache = makeFakeCache();
  const events = [];
  try {
    const buf = await fetchCacheFirst(url, 'streamed-key', cache, {
      onProgress: (e) => events.push({ ...e })
    });
    const u8 = new Uint8Array(buf);
    assert.deepEqual(Array.from(u8), [1, 2, 3, 4, 5, 6, 7, 8, 9],
      'streamed chunks must concatenate in order');
    assert.equal(events.length, 2, 'exactly one progress event per chunk');
    assert.equal(events[0].received, 4);
    assert.equal(events[0].total, 9);
    assert.equal(events[0].label, 'streamed-key');
    assert.equal(events[1].received, 9);
    assert.equal(events[1].total, 9);
    // Cache must be populated with the streamed bytes too.
    assert.ok(cache.calls.put.length === 1,
      `cache should be populated once; got ${cache.calls.put.length} put calls`);
  } finally { restoreFetch(); }
}

// ---- Test 8: onProgress callback exception is swallowed (best-effort) ----
{
  const chunks = [new Uint8Array([1, 2, 3])];
  globalThis.fetch = async () => {
    let i = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      }
    });
    return {
      ok: true,
      status: 200, statusText: 'OK',
      headers: { get: () => '3' },
      body: stream
    };
  };
  try {
    const buf = await fetchCacheFirst('https://example.com/err.bin', 'k', null, {
      onProgress: () => { throw new Error('synthetic onProgress failure'); }
    });
    assert.equal(buf.byteLength, 3,
      'fetchCacheFirst must complete even when onProgress throws');
  } finally { restoreFetch(); }
}

// ---- Test 9: Schaefer-style lazy channel loading fetches only needed shards ----
{
  const originalCaches = globalThis.caches;
  globalThis.caches = undefined;
  const fetched = [];
  const index = {
    dtype: 'float16',
    shape: [4, 2, 1, 1],
    voxelsPerMap: 2,
    shards: [
      {
        id: '001-002',
        sourceUrl: 'https://example.com/schaefer-shard-a.bin',
        cacheKey: 'schaefer-shard-a',
        channelLabels: ['1', '2']
      },
      {
        id: '003-004',
        sourceUrl: 'https://example.com/schaefer-shard-b.bin',
        cacheKey: 'schaefer-shard-b',
        channelLabels: ['3', '4']
      }
    ]
  };
  globalThis.fetch = async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href.includes('manifest.json')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            connectomeAssets: [{
              id: 'schaefer400-test-pack',
              sourceUrl: 'https://example.com/schaefer-full.bin',
              indexSourceUrl: 'https://example.com/schaefer-index.json',
              cacheKey: 'schaefer-test-pack',
              supportStatus: 'supported'
            }]
          };
        }
      };
    }
    if (href === 'https://example.com/schaefer-index.json') {
      const payload = new TextEncoder().encode(JSON.stringify(index)).buffer;
      return { ok: true, status: 200, async arrayBuffer() { return payload; } };
    }
    if (href === 'https://example.com/schaefer-shard-b.bin') {
      const payload = new Uint8Array([1, 2, 3, 4]).buffer;
      return { ok: true, status: 200, async arrayBuffer() { return payload; } };
    }
    throw new Error(`unexpected fetch in lazy-channel test: ${href}`);
  };

  try {
    const result = await loadConnectomeChannelsFromManifest('schaefer400-test-pack', ['3']);
    assert.equal(result.shards.length, 1,
      'lazy connectome loading must return only shards containing requested channels');
    assert.deepEqual(result.shards[0].neededLabels, ['3'],
      'lazy connectome loading must record the exact requested labels per shard');
    assert.ok(!fetched.includes('https://example.com/schaefer-full.bin'),
      'lazy connectome loading must not fetch the whole Schaefer pack');
    assert.ok(!fetched.includes('https://example.com/schaefer-shard-a.bin'),
      'lazy connectome loading must not fetch unrelated Schaefer shards');
    assert.ok(fetched.includes('https://example.com/schaefer-shard-b.bin'),
      'lazy connectome loading must fetch the shard containing the requested parcel');
  } finally {
    restoreFetch();
    globalThis.caches = originalCaches;
  }
}

// ---- NIfTI parser fallback ----
// The page installs nifti-reader-js with a script tag. Without that global
// the loader must import the bundled parser itself (web/nifti-js/index.js,
// generated by `pnpm runtime-support`, the pretest step) and decode with it.
{
  const { writeNifti1 } = await import(pathToFileURL(path.join(ROOT, 'web/js/modules/nifti-writer.js')).href);
  const savedNifti = globalThis.nifti;
  delete globalThis.nifti;
  try {
    const voxels = Float32Array.from({ length: 24 }, (_, i) => i * 0.5);
    const decoded = await decodeNiftiBuffer(writeNifti1(voxels, { dims: [2, 3, 4] }));
    assert.deepEqual(Array.from(decoded.dims), [2, 3, 4], 'decoded with the bundled parser');
    assert.deepEqual(Array.from(decoded.data), Array.from(voxels));
    assert.equal(typeof globalThis.nifti?.readHeader, 'function', 'the bundled parser installed itself');
  } finally {
    globalThis.nifti = savedNifti;
  }
}

console.log('atlas-loader cache OK: URL fragment fix + streaming progress + lazy channel loading + parser fallback + failure cases.');

// Abort reaches the network request and also rejects a pending cache hit.
{
  const controller = new AbortController();
  let abortedInFetch = false;
  globalThis.fetch = async (url, { signal }) => new Promise((resolve, reject) => {
    assert.ok(signal instanceof AbortSignal);
    signal.addEventListener('abort', () => {
      abortedInFetch = true;
      reject(signal.reason);
    }, { once: true });
  });
  const loading = fetchCacheFirst('https://example.com/abort', 'abort', null, { signal: controller.signal });
  controller.abort();
  await assert.rejects(loading, { name: 'AbortError' });
  assert.equal(abortedInFetch, true, 'abort signal propagates to the underlying network request');
  restoreFetch();

  const cachedController = new AbortController();
  let finishCache;
  const cached = fetchCacheFirst('https://example.com/cache', 'cache', {
    match: () => new Promise(resolve => { finishCache = resolve; }),
  }, { signal: cachedController.signal });
  cachedController.abort();
  finishCache({ arrayBuffer: async () => new ArrayBuffer(1) });
  await assert.rejects(cached, { name: 'AbortError' });
}

// Transient HTTP 5xx responses are retried before failing.
{
  let calls = 0;
  const payload = new Uint8Array([7, 11]).buffer;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'Retry-After': '0' }),
        body: { cancel: async () => {} }
      };
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => payload
    };
  };
  try {
    const buf = await fetchCacheFirst('https://example.com/transient-503.bin', null, null);
    assert.equal(calls, 2, 'transient 503 triggers a retry');
    assert.deepEqual(Array.from(new Uint8Array(buf)), [7, 11]);
  } finally {
    restoreFetch();
  }
}

// decodeNiftiBuffer applies NIfTI-1 scl_slope / scl_inter scaling when scl_slope is non-zero.
{
  const niftiMod = await import('nifti-reader-js');
  const savedNifti = globalThis.nifti;
  globalThis.nifti = niftiMod.default || niftiMod;
  try {
    const buf = new ArrayBuffer(352 + 8);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, 2, true);
    dv.setInt16(44, 2, true);
    dv.setInt16(46, 2, true);
    dv.setInt16(70, 2, true); // uint8
    dv.setInt16(72, 8, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 0.125, true); // scl_slope
    dv.setFloat32(116, 0, true);     // scl_inter
    new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
    new Uint8Array(buf, 352, 8).set([0, 1, 2, 3, 4, 5, 6, 7]);
    const decoded = await decodeNiftiBuffer(buf);
    assert.ok(decoded.data instanceof Float32Array, 'scaled NIfTI returns Float32Array');
    assert.deepEqual(Array.from(decoded.data), [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]);
  } finally {
    globalThis.nifti = savedNifti;
  }
}
