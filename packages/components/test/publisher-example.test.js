import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../src/file-io/hash.js';
import { VERIFIED_ASSET_CACHE } from '../src/worker/fetchModel.js';
import {
  accumulateHallePlane,
  clearPublisherExampleCache,
  fetchExampleFile,
  publisherSpec,
} from '../src/worker/publisherExample.js';

function stubGlobal(t, prop, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, prop);
  Object.defineProperty(globalThis, prop, { configurable: true, writable: true, value });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, prop, prev);
    else delete globalThis[prop];
  });
}

function mockCacheStorage(t) {
  const store = new Map();
  const log = [];
  stubGlobal(t, 'location', new URL('https://dental.example.test/ceph-3d/'));
  stubGlobal(t, 'caches', {
    async open(name) {
      log.push(['open', name]);
      return {
        async match(url) {
          log.push(['match', url]);
          const saved = store.get(url);
          return saved ? new Response(saved.slice(0)) : undefined;
        },
        async put(url, response) {
          log.push(['put', url]);
          store.set(url, new Uint8Array(await response.arrayBuffer()));
        },
        async delete(url) {
          log.push(['delete', url]);
          store.delete(url);
        },
      };
    },
  });
  return { store, log };
}

test('fetchExampleFile caches verified extracted publisher output in memory and Cache Storage, evicts corrupt entries, and respects AbortSignal and cache: null', async (t) => {
  clearPublisherExampleCache();
  t.after(() => clearPublisherExampleCache());

  // Use cbct-ios-fuse (ios) so extractPublisherFile actively transforms the payload (zeroing the 80-byte STL header).
  const spec = publisherSpec({ publisher: 'cbct-ios-fuse', role: 'ios' });
  const rawMember = new Uint8Array(128);
  for (let i = 0; i < rawMember.length; i++) rawMember[i] = (i * 13 + 7) & 0xff;
  const expectedExtracted = rawMember.slice();
  expectedExtracted.fill(0, 0, 80);
  const extractedDigest = await sha256(expectedExtracted);
  const asset = {
    publisher: 'cbct-ios-fuse',
    role: 'ios',
    url: spec.url,
    bytes: expectedExtracted.byteLength,
    sha256: extractedDigest,
  };

  const { store, log } = mockCacheStorage(t);
  const cacheUrl = `https://dental.example.test/__neurodesk_cache__/sha256/${extractedDigest}`;
  let fetches = 0;
  const fetchAsset = async () => {
    fetches++;
    return rawMember.buffer.slice(0);
  };

  // 1. Pre-aborted signal rejects before touching cache or fetching.
  await assert.rejects(
    fetchExampleFile(asset, fetchAsset, { signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
  assert.equal(fetches, 0);
  assert.deepEqual(log, []);

  // 2. First load fetches, strips the 80-byte STL header, verifies SHA-256, and populates both caches.
  const first = new Uint8Array(await fetchExampleFile(asset, fetchAsset, {}));
  assert.equal(fetches, 1);
  assert.deepEqual(first, expectedExtracted);
  assert.equal(store.has(cacheUrl), true);
  assert.deepEqual(store.get(cacheUrl), expectedExtracted);
  assert.ok(log.some(([op, arg]) => op === 'open' && arg === VERIFIED_ASSET_CACHE));

  // Mutating the returned view must not corrupt cached bytes.
  first.fill(0xaa);

  // 3. Second load hits in-memory cache: 0 fetches, 0 extra Cache Storage ops, intact bytes.
  const logBeforeMemHit = log.length;
  const second = new Uint8Array(await fetchExampleFile(asset, fetchAsset, {}));
  assert.equal(fetches, 1);
  assert.equal(log.length, logBeforeMemHit);
  assert.deepEqual(second, expectedExtracted);

  // 4. Clearing in-memory cache falls through to Cache Storage: still 0 fetches and intact bytes.
  clearPublisherExampleCache();
  const third = new Uint8Array(await fetchExampleFile(asset, fetchAsset, {}));
  assert.equal(fetches, 1);
  assert.deepEqual(third, expectedExtracted);

  // 5. Corrupt entry in Cache Storage (wrong digest) is evicted, re-fetched, and replaced.
  clearPublisherExampleCache();
  store.set(cacheUrl, new Uint8Array(expectedExtracted.byteLength).fill(0x55));
  const fourth = new Uint8Array(await fetchExampleFile(asset, fetchAsset, {}));
  assert.equal(fetches, 2);
  assert.deepEqual(fourth, expectedExtracted);
  assert.ok(log.some(([op, arg]) => op === 'delete' && arg === cacheUrl));
  assert.deepEqual(store.get(cacheUrl), expectedExtracted);

  // 6. cache: null bypasses both in-memory and Cache Storage reads and writes.
  clearPublisherExampleCache();
  store.clear();
  const logBeforeNoCache = log.length;
  const fifth = new Uint8Array(await fetchExampleFile(asset, fetchAsset, { cache: null }));
  const sixth = new Uint8Array(await fetchExampleFile(asset, fetchAsset, { cache: null }));
  assert.equal(fetches, 4);
  assert.equal(log.length, logBeforeNoCache);
  assert.equal(store.size, 0);
  assert.deepEqual(fifth, expectedExtracted);
  assert.deepEqual(sixth, expectedExtracted);
});

test('accumulateHallePlane matches exact 10x10 block downsampling across word halves, edges, and z slices', () => {
  const width = 1150;
  const height = 1700;
  const sliceLen = 115 * 170;
  const planeA = new Uint16Array(width * height);
  const planeB = new Uint16Array(width * height);

  // Place bone voxels covering both low/high 16-bit halves of each 5-word block,
  // MSB-set values (0x8000, 0xffff), block boundaries (x=9/10, y=9/10), and far corners.
  const samplesA = [
    [0, 0, 1],
    [1, 0, 0x8000],
    [8, 0, 0x00ff],
    [9, 0, 0xff00],
    [10, 0, 0xffff],
    [11, 9, 42],
    [1148, 1690, 0x8001],
    [1149, 1699, 7],
  ];
  for (const [x, y, val] of samplesA) planeA[y * width + x] = val;
  // Fill one entire 10x10 block at (bx=3, by=5) in planeA -> 100 hits in one block.
  for (let dy = 0; dy < 10; dy++) {
    for (let dx = 0; dx < 10; dx++) {
      planeA[(50 + dy) * width + (30 + dx)] = 1 + dx + dy;
    }
  }
  // Second plane overlapping the same z-slice to verify additive accumulation.
  planeB[0] = 3;
  planeB[50 * width + 30] = 0x8000;
  planeB[1699 * width + 1149] = 9;

  const actual = new Uint16Array(sliceLen * 3);
  const zBase = 2 * sliceLen;
  const countA = accumulateHallePlane(new Uint32Array(planeA.buffer), actual, zBase);
  const countB = accumulateHallePlane(new Uint32Array(planeB.buffer), actual, zBase);

  // Reference naive accumulator matching the original mathematical definition.
  const expected = new Uint16Array(sliceLen * 3);
  const naive = (plane) => {
    let total = 0;
    for (let i = 0; i < plane.length; i++) {
      if (!plane[i]) continue;
      const row = Math.floor(i / width);
      expected[zBase + Math.floor(row / 10) * 115 + Math.floor((i - row * width) / 10)]++;
      total++;
    }
    return total;
  };
  assert.equal(countA, naive(planeA));
  assert.equal(countB, naive(planeB));
  assert.deepEqual(actual, expected);
  assert.equal(actual[zBase + 5 * 115 + 3], 101);
  assert.equal(actual[zBase], 5);
  assert.equal(actual[zBase + 169 * 115 + 114], 3);
});
