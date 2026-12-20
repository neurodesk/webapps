import assert from 'node:assert/strict'
import test from 'node:test'
import opening from '../opening.json' with { type: 'json' }
import { dandiZarrStoreUrl } from '../src/dandi_archive.ts'
import { dandiRevision } from '../src/opening_revision.ts'
import { PlaneCache } from '../src/plane_cache.ts'
import { VolumePlaneSource } from '../src/volume_plane_source.ts'

const roots = opening.stores.map(({ id }) => dandiZarrStoreUrl(id))
const lifetime = new AbortController().signal
const changed = '0123456789abcdef0123456789abcdef-2--1234'

test('prepared views require a live checksum match and completed ingestion for every strip', async t => {
  const results = opening.stores.map(({ id, checksum }) => ({
    zarr_id: id, checksum, status: 'Complete',
  }))
  const lookup = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.cache, 'no-store')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    const store = results.find(entry => url === `https://api.dandiarchive.org/api/zarr/${entry.zarr_id}/`)
    return Response.json(store)
  })
  const first = await dandiRevision(roots, lifetime)
  assert.equal(first.prepared, true)
  assert.equal(lookup.mock.callCount(), 10)
  results[2].checksum = changed
  const next = await dandiRevision(roots, lifetime)
  assert.equal(next.prepared, false)
  assert.notEqual(next.key, first.key)
  results[0].status = 'Pending'
  assert.equal(await dandiRevision(roots, lifetime), null)
})

test('unprepared DANDI sources respect order, incomplete stores, private URLs and revision outages', async t => {
  let status = 'Complete'
  const lookup = t.mock.method(globalThis, 'fetch', async url => {
    const id = url.split('/').at(-2)
    return Response.json({ zarr_id: id, status, checksum: changed })
  })
  const urls = roots.slice(0, 2)
  const first = await dandiRevision(urls, lifetime)
  assert.equal(first.prepared, false)
  assert.notEqual((await dandiRevision(urls.toReversed(), lifetime)).key, first.key)
  status = 'Pending'
  assert.equal(await dandiRevision(urls, lifetime), null)
  const before = lookup.mock.callCount()
  assert.equal(await dandiRevision([...roots, ...roots], lifetime), null)
  assert.equal(await dandiRevision([roots[0], roots[0]], lifetime), null)
  for (const root of [roots[0] + '?signature=value', 'https://example.org/a/', 'file:///image']) {
    assert.equal(await dandiRevision([root], lifetime), null)
  }
  assert.equal(lookup.mock.callCount(), before)
  lookup.mock.mockImplementation(async () => { throw new Error('offline') })
  assert.equal(await dandiRevision(roots, lifetime), null)
})

function volume(store, { key = 'test', index = 1, tileSize = 3, plane = 'axial', dtype = 512 } = {}) {
  const writes = []
  const hits = []
  const reads = []
  const source = new VolumePlaneSource({
    levels: [{ level: 0, shape: [7, 5, 4], spacing: [1, 1, 1] }],
    datatypeCode: dtype,
    planeCache: new PlaneCache(Promise.resolve({ key, prepared: false }), lifetime, {
      async read(id, _size, progress, signal) { return store.get(id, progress, signal) ?? null },
      async write(id, bytes) {
        writes.push(bytes)
        store.set(id, bytes)
      },
    }),
    onPlaneHit: bytes => hits.push(bytes),
    async fetchChunk({ texOrigin, texDims, bytesPerVoxel }) {
      reads.push(texOrigin)
      const [x, y, z] = texOrigin
      const [w, h, d] = texDims
      const Type = bytesPerVoxel === 2 ? Uint16Array : Uint8Array
      const values = Type.from({ length: w * h * d }, (_, i) =>
        (x + i % w) + (y + Math.floor(i / w) % h) * 10 + (z + Math.floor(i / (w * h))) * 10000)
      return new Uint8Array(values.buffer)
    },
  }, { name: 'slice', id: 'slice', window: [0, 60000], index, plane, tileSize })
  const [level] = source.manifest.levels
  const load = (i, signal) => source.fetchTileSamples(level, level.tiles[i], [0], signal)
  return { source, load, writes, hits, reads, count: level.tiles.length }
}

test('only complete slices persist, even with duplicate, aborted, partial and out-of-order edge tiles', async () => {
  const store = new Map()
  const first = volume(store)
  for (let i = first.count - 1; i > 0; i--) await first.load(i)
  await first.load(1)
  await assert.rejects(first.load(0, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(store.size, 0)
  await first.load(0)
  await first.load(1)
  assert.equal(first.writes.length, 1)
  const values = new Uint16Array(first.writes[0].buffer)
  assert.deepEqual([...values], Array.from({ length: 35 }, (_, i) => 10000 + i % 7 + Math.floor(i / 7) * 10))
  assert.equal(first.source.usedPlaneCache(0), false)
  first.source.releasePlaneBuffers()
  assert.equal(first.source.usedPlaneCache(0), true)
  await first.load(0)
  assert.equal(first.hits.length, 1)

  const repeat = volume(store, { tileSize: 4 })
  const edge = await repeat.load(3)
  assert.deepEqual([...edge.samples], [10044, 10045, 10046])
  assert.equal(repeat.reads.length, 0)
  assert.equal(repeat.hits.length, 1)
  for (const change of [{ key: 'updated' }, { index: 2 }, { plane: 'sagittal' }, { dtype: 2 }]) {
    const different = volume(store, change)
    await different.load(0)
    assert.equal(different.reads.length, 1)
  }
})

test('denied storage does not fail an image, and a cancelled cache hit is never delivered', async () => {
  const store = {
    get() { throw new Error('blocked') },
    set() { throw new Error('full') },
  }
  const native = volume(store, { tileSize: 16 })
  const result = await native.load(0)
  assert.equal(result.samples.at(-1), 10046)
  await new Promise(resolve => setImmediate(resolve))
  native.source.releasePlaneBuffers()
  assert.equal(native.source.usedPlaneCache(0), false)
  await native.load(0)
  assert.equal(native.reads.length, 2)
  const waiter = Promise.withResolvers()
  const delayed = volume({ get: () => waiter.promise })
  const controller = new AbortController()
  const pending = delayed.load(0, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  waiter.resolve(new Uint8Array(70))
  assert.equal(delayed.hits.length, 0)
  assert.equal(delayed.reads.length, 0)
})

test('one slow revision check releases all panes and can still validate the completed native slices', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const revision = Promise.withResolvers()
  const saved = new Map()
  const cache = new PlaneCache(revision.promise, lifetime, {
    async read(key) { return saved.get(key) ?? null },
    async write(key, pixels) { saved.set(key, pixels) },
  })
  const tile = { x: 0, y: 0, width: 2, height: 2 }
  const level = { index: 0, width: 2, height: 2, columns: 1, tiles: [tile] }
  const slice = { level, shape: [2, 2, 2], plane: 'axial', index: 0, bytesPerVoxel: 1 }
  const first = cache.open(slice)
  const waiting = first.read(tile)
  t.mock.timers.tick(901)
  assert.equal(await waiting, null)
  const second = cache.open({ ...slice, index: 1 })
  assert.equal(await second.read(tile), null)
  const pixels = new Uint8Array([21, 34, 55, 89])
  first.record(tile, pixels)
  assert.equal(saved.size, 0)
  revision.resolve({ key: 'completed', prepared: false })
  await new Promise(setImmediate)
  assert.deepEqual(await cache.open(slice).read(tile), pixels)
  assert.equal(saved.size, 1)
})

test('a late startup timer lets an already queued revision finish once, then falls back if still stalled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const pixels = Uint8Array.of(10, 20, 30, 40)
  const tile = { x: 0, y: 0, width: 2, height: 2 }
  const level = { index: 0, width: 2, height: 2, columns: 1, tiles: [tile] }
  const visit = () => {
    const revision = Promise.withResolvers()
    const cache = new PlaneCache(revision.promise, lifetime, {
      async read() { return pixels },
      async write() { throw new Error('unexpected write') },
    })
    const plane = cache.open({ level, shape: [2, 2, 2], plane: 'axial', index: 0, bytesPerVoxel: 1 })
    const waiting = plane.read(tile)
    // The first WebGL frame delayed dispatch of both the timer and the response.
    now += 1100
    t.mock.timers.tick(900)
    return { revision, waiting }
  }
  const ready = visit()
  ready.revision.resolve({ key: 'verified', prepared: false })
  assert.deepEqual(await ready.waiting, pixels)
  const stalled = visit()
  now += 1100
  t.mock.timers.tick(101)
  assert.equal(await stalled.waiting, null)
})

test('a stalled bundle or storage lookup releases an aborted tile and still serves a second consumer', async () => {
  const waiter = Promise.withResolvers()
  const started = Promise.withResolvers()
  const opened = volume({ get() { started.resolve(); return waiter.promise } })
  const controller = new AbortController()
  const first = opened.load(0, controller.signal)
  const second = opened.load(1)
  await started.promise
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  waiter.resolve(new Uint8Array(70).fill(3))
  const samples = await second
  assert.equal(samples.samples[0], 771)
  assert.equal(opened.hits.length, 1)
  assert.equal(opened.reads.length, 0)
})

test('a responsive storage lookup survives slow startup, but a stalled stage still falls back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const startRead = async () => {
    const started = Promise.withResolvers()
    const stored = Promise.withResolvers()
    const opened = volume({
      get(_key, progress, signal) {
        started.resolve({ progress, signal })
        return stored.promise
      },
    })
    const tile = opened.load(0)
    const { progress, signal } = await started.promise
    t.mock.timers.tick(1100)
    progress() // database opened
    t.mock.timers.tick(500)
    progress() // bytes read, checksum pending
    return { opened, stored, tile, signal }
  }
  const hit = await startRead()
  t.mock.timers.tick(400)
  hit.stored.resolve(new Uint8Array(70).fill(3))
  assert.equal((await hit.tile).samples[0], 771)
  assert.equal(hit.opened.reads.length, 0)

  const stalled = await startRead()
  t.mock.timers.tick(751)
  assert.equal((await stalled.tile).samples[0], 10000)
  assert.equal(stalled.signal.aborted, true)
  stalled.stored.resolve(new Uint8Array(70).fill(3))
  await new Promise(setImmediate)
  assert.equal(stalled.opened.hits.length, 0)
  assert.equal(stalled.opened.reads.length, 1)
})
