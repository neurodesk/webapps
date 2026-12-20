import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import { AbortableTaskPool } from '../src/abortable_task_pool.ts'
import { DecodedChunkCache, withDecodedChunkCaching } from '../src/decoded_chunk_cache.ts'
import { chunkPriority, readRegion, SliceReadHandoff, withChunkScheduler } from '../src/region_reads.ts'
import {
  ConcurrentRangeStore,
  withInflightReadDeduplication,
  withOptionalConsolidatedMetadata,
} from '../src/zarr_store.ts'

const encoder = new TextEncoder()

test('only concurrent ranges of one object bypass the HTTP cache until the first body settles', async () => {
  const requests = []
  const held = Promise.withResolvers()
  const store = new ConcurrentRangeStore('https://volumes.test/a/', {
    async fetch(request) {
      requests.push([new URL(request.url).pathname, request.headers.get('range'), request.cache])
      if (requests.length === 1) {
        return new Response(new ReadableStream({ start: controller => held.resolve(controller) }), { status: 206 })
      }
      return new Response(Uint8Array.of(11), { status: 206 })
    },
  })
  const cached = zarr.withByteCaching(withInflightReadDeduplication(store))
  const read = (path, offset) => cached.getRange(path, { offset, length: 1 })
  const first = read('/x', 2)
  const body = await held.promise
  await new Promise(resolve => setImmediate(resolve))
  const parallel = await Promise.all([read('/x', 5), read('/x', 5), read('/y', 2)])
  body.enqueue(Uint8Array.of(8))
  body.close()
  assert.deepEqual(await first, Uint8Array.of(8))
  assert.deepEqual(parallel.map(bytes => bytes[0]), [11, 11, 11])
  await read('/x', 5)
  await read('/x', 8)
  assert.deepEqual(requests, [
    ['/a/x', 'bytes=2-2', 'default'],
    ['/a/x', 'bytes=5-5', 'no-store'],
    ['/a/y', 'bytes=2-2', 'default'],
    ['/a/x', 'bytes=8-8', 'default'],
  ])
})

test('parallel index and payload requests respect explicit HTTP cache policies', async () => {
  const reads = []
  const release = Promise.withResolvers()
  const fetch = async request => {
    reads.push([request.headers.get('range'), request.cache])
    await release.promise
    return new Response(Uint8Array.of(1), { status: 206 })
  }
  const normal = new ConcurrentRangeStore('https://volumes.test/', { fetch, useSuffixRequest: true })
  const explicit = new ConcurrentRangeStore('https://other.test/', { fetch, overrides: { cache: 'force-cache' } })
  const range = { offset: 0, length: 1 }
  const pending = [
    normal.getRange('/shard', { suffixLength: 1 }),
    normal.getRange('/shard', range),
    explicit.getRange('/shard', range),
    explicit.getRange('/shard', { ...range, offset: 1 }),
  ]
  release.resolve()
  await Promise.all(pending)
  await normal.getRange('/shard', range)
  assert.deepEqual(reads, [
    ['bytes=-1', 'default'],
    ['bytes=0-0', 'no-store'],
    ['bytes=0-0', 'force-cache'],
    ['bytes=1-1', 'force-cache'],
    ['bytes=0-0', 'default'],
  ])
})

test('a cancelled range releases the browser cache entry and keeps other reads independent', async () => {
  const caches = []
  const store = new ConcurrentRangeStore('https://volumes.test/', {
    async fetch(request) {
      caches.push(request.cache)
      if (caches.length === 1) {
        await new Promise((_, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))
      }
      return new Response(Uint8Array.of(24), { status: 206 })
    },
  })
  const controller = new AbortController()
  const read = (offset, options) => store.getRange('/shard', { offset, length: 1 }, options)
  const first = read(0, { signal: controller.signal })
  const other = read(1)
  await read(2, { cache: 'reload' })
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.deepEqual(await other, await read(3))
  assert.deepEqual(caches, ['default', 'no-store', 'reload', 'default'])
})

function metadataDocument(length = 1) {
  return encoder.encode(
    JSON.stringify({
      zarr_consolidated_format: 1,
      metadata: {
        '.zgroup': { zarr_format: 2 },
        '.zattrs': { multiscales: [] },
        '0/.zarray': {
          zarr_format: 2,
          shape: [length],
          chunks: [1],
          dtype: '|u1',
          compressor: null,
          fill_value: 0,
          order: 'C',
          filters: null,
        },
        '0/.zattrs': {},
      },
    }),
  )
}

test('opens v2 group and arrays from one consolidated metadata request', async () => {
  const requests = []
  const store = {
    async get(path) {
      requests.push(path)
      return path === '/.zmetadata' ? metadataDocument() : undefined
    },
  }

  const consolidated = await withOptionalConsolidatedMetadata(store)
  const root = zarr.root(consolidated)
  await zarr.open(root, { kind: 'group' })
  await zarr.open(root.resolve('/0'), { kind: 'array' })

  assert.deepEqual(requests, ['/.zmetadata'])
})

test('only native cache misses wait for the shared plane download slots', async () => {
  const requests = []
  const firstRead = Promise.withResolvers()
  const release = Promise.withResolvers()
  const store = withInflightReadDeduplication({
    async get(path, options) {
      if (path === '/.zmetadata') return metadataDocument(4)
      requests.push(path)
      firstRead.resolve(options.signal)
      await release.promise
      return Uint8Array.of(7)
    },
  })
  const bytes = new Map([['/0/0', Uint8Array.of(42)]])
  const consolidated = await withOptionalConsolidatedMetadata(
    zarr.withByteCaching(store, { cache: bytes }),
  )
  const array = await zarr.open(zarr.root(consolidated).resolve('/0'), { kind: 'array' })
  const decoded = withDecodedChunkCaching(array, {
    cache: new DecodedChunkCache(1024),
    namespace: 'volume',
  })
  const regions = new AbortableTaskPool(1)
  const downloads = new AbortableTaskPool(1)
  const scheduleChunk = (signal, read) => downloads.run(signal, read)
  const slice = (index, { signal } = new AbortController()) =>
    readRegion(regions, { scheduleChunk }, signal, async () => {
      const result = await zarr.get(decoded, [zarr.slice(index, index + 1)], { signal })
      return result.data[0]
    })

  const obsolete = new AbortController()
  const loading = slice(1, obsolete)
  const nativeSignal = await firstRead.promise
  const shared = slice(1)
  const skipped = new AbortController()
  const queued = slice(2, skipped)
  const last = slice(3)
  assert.equal(await slice(0), 42)
  bytes.delete('/0/0')
  assert.equal(await slice(0), 42)
  obsolete.abort()
  skipped.abort()
  await Promise.all([
    assert.rejects(loading, { name: 'AbortError' }),
    assert.rejects(queued, { name: 'AbortError' }),
  ])
  assert.equal(nativeSignal.aborted, false)
  assert.deepEqual(requests, ['/0/1'])
  release.resolve()
  assert.deepEqual(await Promise.all([shared, last]), [7, 7])
  assert.deepEqual(requests, ['/0/1', '/0/3'])
})

test('a late centre tile promotes an already queued shared chunk without promoting its neighbours', async () => {
  const requests = []
  const store = withInflightReadDeduplication({
    async get(path) {
      if (path === '/.zmetadata') return metadataDocument(4)
      requests.push(path)
      return Uint8Array.of(Number(path.at(-1)))
    },
  })
  const root = zarr.root(await withOptionalConsolidatedMetadata(store))
  const decoded = withDecodedChunkCaching(await zarr.open(root.resolve('/0'), { kind: 'array' }), {
    cache: new DecodedChunkCache(1024), namespace: 'overlaps',
  })
  const pool = new AbortableTaskPool(1)
  const schedule = (signal, read, _track, tasks) => pool.run(signal, read, () => chunkPriority(tasks))
  schedule.priority = task => task.tiles.some(tile => tile.x === 4) ? 'centre' : 'active'
  const region = (x, start, end, scheduleChunk = schedule) => {
    const { signal } = new AbortController()
    return readRegion(pool, { scheduleChunk, displayTile: { x, y: 0 } }, signal, async () => {
      const result = await zarr.get(decoded, [zarr.slice(start, end)], { signal })
      return [...result.data]
    })
  }
  pool.deferStarts(1000, 2000)
  const neighbour = region(3, 0, 3)
  await new Promise(resolve => setImmediate(resolve))
  const centre = region(4, 2, 3)
  const otherPane = region(4, 1, 2, (...args) => schedule(...args))
  await new Promise(resolve => setImmediate(resolve))
  pool.resumeStarts()
  assert.deepEqual(await Promise.all([neighbour, centre, otherPane]), [[0, 1, 2], [2], [1]])
  assert.deepEqual(requests, ['/0/2', '/0/0', '/0/1'])
})

test('a side view shares its queued chunk with the active slice and drops cancelled claims', async () => {
  const requests = []
  const store = withInflightReadDeduplication({
    async get(path) {
      if (path === '/.zmetadata') return metadataDocument(5)
      requests.push(path)
      return Uint8Array.of(Number(path.at(-1)))
    },
  })
  const root = zarr.root(await withOptionalConsolidatedMetadata(store))
  const array = withDecodedChunkCaching(await zarr.open(root.resolve('/0'), { kind: 'array' }), {
    cache: new DecodedChunkCache(1024), namespace: 'thin-slices',
  })
  const pool = new AbortableTaskPool(1)
  const pane = priority => Object.assign(
    (signal, read, _track, tasks) => pool.run(signal, read, () => chunkPriority(tasks)),
    { priority },
  )
  const side = pane(() => 'visible')
  const axial = pane(task => task.tiles[0].x === 1 ? 'pointer' : 'active')
  const read = (index, scheduleChunk, { signal } = new AbortController(), x = 0) =>
    readRegion(pool, { scheduleChunk, displayTile: { x, y: 0 } }, signal, async () =>
      (await array.getChunk([index], { signal })).data[0])
  pool.deferStarts(1000, 2000)
  const background = [0, 1, 2, 3, 4].map(i => read(i, side))
  await new Promise(resolve => setImmediate(resolve))
  const cancelled = new AbortController()
  const stale = read(2, axial, cancelled, 1)
  const focus = read(3, axial)
  const pointer = read(4, axial, undefined, 1)
  cancelled.abort()
  await assert.rejects(stale, { name: 'AbortError' })
  pool.resumeStarts()
  assert.deepEqual(await Promise.all([focus, pointer, ...background]), [3, 4, 0, 1, 2, 3, 4])
  assert.deepEqual(requests, ['/0/4', '/0/3', '/0/0', '/0/1', '/0/2'])
})

test('3D and export waiters keep a fair turn on queued fallback chunks after a pan', async () => {
  const reads = []
  const store = withInflightReadDeduplication({
    async get(path) {
      if (path === '/.zmetadata') return metadataDocument(7)
      const index = Number(path.at(-1))
      reads.push(index)
      return Uint8Array.of(index)
    },
  })
  const root = zarr.root(await withOptionalConsolidatedMetadata(store))
  const array = withDecodedChunkCaching(await zarr.open(root.resolve('/0'), { kind: 'array' }), {
    cache: new DecodedChunkCache(1024), namespace: 'export',
  })
  const pool = new AbortableTaskPool(1)
  const schedule = (signal, read, _track, tasks) => pool.run(signal, read, () => chunkPriority(tasks))
  schedule.priority = task => task.tiles[0].x >= 4 ? 'active' : 'fallback'
  pool.deferStarts(1000, 2000)
  const panes = Array.from({ length: 7 }, () => new AbortController())
  const tiles = panes.map(({ signal }, x) => readRegion(pool,
    { scheduleChunk: schedule, displayTile: { x, y: 0 } }, signal, () => array.getChunk([x], { signal })))
  await new Promise(resolve => setImmediate(resolve))
  const cancelled = new AbortController()
  const stale = array.getChunk([1], { signal: cancelled.signal })
  const brick = array.getChunk([2], { signal: new AbortController().signal })
  const exported = array.getChunk([3])
  cancelled.abort()
  panes[2].abort()
  await assert.rejects(stale, { name: 'AbortError' })
  await assert.rejects(tiles[2], { name: 'AbortError' })
  pool.resumeStarts()
  const results = await Promise.all([brick, exported, ...tiles.filter((_, i) => i !== 2)])
  assert.deepEqual(results.map(chunk => chunk.data[0]), [2, 3, 0, 1, 3, 4, 5, 6])
  assert.deepEqual(reads, [4, 5, 2, 6, 3, 0, 1])
})

test('a second pane can hand off an in-flight read after the original pane leaves', async () => {
  for (const late of [false, true]) {
    const started = Promise.withResolvers()
    const done = Promise.withResolvers()
    let requests = 0
    const store = withInflightReadDeduplication({
      async get(path, { signal }) {
        if (path === '/.zmetadata') return metadataDocument()
        requests++
        started.resolve(signal)
        await done.promise
        return Uint8Array.of(42)
      },
    })
    const root = zarr.root(await withOptionalConsolidatedMetadata(store))
    const array = withDecodedChunkCaching(await zarr.open(root.resolve('/0'), { kind: 'array' }), {
      cache: new DecodedChunkCache(4096), namespace: 'handoff',
    })
    const pool = new AbortableTaskPool(1)
    const pane = () => {
      const handoff = new SliceReadHandoff()
      const schedule = (signal, read, track) => pool.run(signal, () => {
        track(handoff)
        return read()
      })
      schedule.handoff = handoff
      return schedule
    }
    const read = (schedule, { signal }) => withChunkScheduler(signal, schedule,
      () => array.getChunk([0], { signal }))
    const side = new AbortController()
    const initial = read(pane(), side)
    if (late) await started.promise
    const axial = pane()
    const prior = new AbortController()
    const joined = read(axial, prior)
    const sent = await started.promise
    side.abort()
    await assert.rejects(initial, { name: 'AbortError' })
    axial.handoff.replace()
    prior.abort()
    await assert.rejects(joined, { name: 'AbortError' })
    assert.equal(sent.aborted, false)
    const next = read(axial, new AbortController())
    axial.handoff.cancel()
    done.resolve()
    assert.equal((await next).data[0], 42)
    assert.equal(requests, 1)
  }
})

test('a replacement slice can claim a running chunk or a decode that finishes between views', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const downloads = new AbortableTaskPool(3)
  const handoff = new SliceReadHandoff()
  const requests = []
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers())
  const store = withInflightReadDeduplication({
    async get(path, { signal }) {
      if (path === '/.zmetadata') return metadataDocument(4)
      const index = Number(path.split('/').at(-1))
      requests.push({ index, signal })
      await gates[index].promise
      return Uint8Array.of(20 + index)
    },
  })
  const root = zarr.root(await withOptionalConsolidatedMetadata(store))
  const array = withDecodedChunkCaching(await zarr.open(root.resolve('/0'), { kind: 'array' }), {
    cache: new DecodedChunkCache(1024),
    namespace: 'custom',
  })
  const scheduleChunk = (signal, read, track) =>
    downloads.run(signal, () => {
      track?.(handoff)
      return read()
    })
  const read = (index, { signal }) => readRegion(downloads, { scheduleChunk }, signal, async () => {
    const value = await array.getChunk([index], { signal })
    return value.data[0]
  })
  const prior = new AbortController()
  const priorReads = gates.map((_, index) => read(index, prior))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  await tick()
  handoff.replace()
  prior.abort()
  await Promise.all(priorReads.map(result => assert.rejects(result, { name: 'AbortError' })))
  assert.deepEqual(requests.map(r => r.index), [0, 1, 2])
  assert.ok(requests.every(r => !r.signal.aborted))
  gates[0].resolve()
  await tick()
  const next = new AbortController()
  assert.equal(await read(0, next), 20)
  const joined = read(1, next)
  t.mock.timers.tick(300)
  // No one wanted chunk 2. Chunk 3 was still queued when the view changed.
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(requests[1].signal.aborted, false)
  gates[1].resolve()
  gates[2].resolve()
  assert.equal(await joined, 21)
  assert.deepEqual(requests.map(r => r.index), [0, 1, 2])
})

test('a reslice during decode reuses both the finished download and the pending decode', async () => {
  const cache = new DecodedChunkCache(1024)
  const handoff = new SliceReadHandoff()
  const downloads = new AbortableTaskPool(2)
  const decoding = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const requests = []
  const store = withInflightReadDeduplication({
    async get(path) {
      requests.push(path)
      return Uint8Array.of(path === '/index' ? 12 : 54)
    },
  })
  const schedule = (signal, read, track) => downloads.run(signal, () => {
    track(handoff)
    return read()
  })
  const get = signal => cache.getOrLoad('chunk', signal, (shared, track) =>
    withChunkScheduler(shared, schedule, async () => {
      const [index, bytes] = await Promise.all(['/index', '/payload'].map(path =>
        store.get(path, { signal: shared })))
      decoding.resolve(shared)
      await finish.promise
      shared.throwIfAborted()
      return { data: Uint8Array.of(index[0] + bytes[0]) }
    }, track))
  const old = new AbortController()
  const before = get(old.signal)
  const shared = await decoding.promise
  handoff.replace()
  old.abort()
  await assert.rejects(before, { name: 'AbortError' })
  assert.equal(shared.aborted, false)
  const intermediate = new AbortController()
  const joined = get(intermediate.signal)
  handoff.replace()
  intermediate.abort()
  await assert.rejects(joined, { name: 'AbortError' })
  assert.equal(shared.aborted, false)
  const after = get(new AbortController().signal)
  handoff.cancel()
  finish.resolve()
  assert.deepEqual([...(await after).data], [66])
  assert.deepEqual(requests, ['/index', '/payload'])
  assert.equal(cache.misses, 1)
})

const direct = (_, read) => read()

function visibleRange(store, path, range, { signal } = new AbortController(), schedule = direct) {
  return withChunkScheduler(signal, schedule, () => store.getRange(path, range, { signal }))
}

test('visible shard reads combine adjacent bytes only, preserving order, cache keys and independent cancellation', async () => {
  const requests = []
  const gate = Promise.withResolvers()
  const store = zarr.withByteCaching(withInflightReadDeduplication({
    async getRange(path, range, { signal }) {
      requests.push({ path, ...range, signal })
      await gate.promise
      return Uint8Array.from({ length: range.length }, (_, i) => range.offset + i)
    },
  }))
  const stale = new AbortController()
  const tail = visibleRange(store, '/a', { offset: 13, length: 2 })
  const head = visibleRange(store, '/a', { offset: 10, length: 3 })
  const obsolete = visibleRange(store, '/a', { offset: 15, length: 4 }, stale)
  const gap = visibleRange(store, '/a', { offset: 20, length: 1 })
  const other = visibleRange(store, '/b', { offset: 21, length: 1 })
  await new Promise(resolve => setImmediate(resolve))
  stale.abort()
  await assert.rejects(obsolete, { name: 'AbortError' })
  assert.equal(requests[0].signal.aborted, false)
  gate.resolve()
  assert.deepEqual((await Promise.all([tail, head, gap, other])).map(data => [...data]), [
    [13, 14], [10, 11, 12], [20], [21],
  ])
  const cached = await visibleRange(store, '/a', { offset: 13, length: 2 })
  assert.equal(cached.buffer.byteLength, 2)
  assert.deepEqual(requests.map(({ path, offset, length }) => [path, offset, length]), [
    ['/a', 10, 9], ['/a', 20, 1], ['/b', 21, 1],
  ])
})

test('queued ranges keep centre priority and regroup around a cancelled tile before any I/O', async () => {
  const reads = []
  const store = withInflightReadDeduplication({
    async getRange(path, { offset, length }) {
      reads.push([path, offset, length])
      return Uint8Array.from({ length }, (_, i) => offset + i)
    },
  })
  const pool = new AbortableTaskPool(1)
  const schedule = (signal, read) => pool.run(signal, read)
  const gate = Promise.withResolvers()
  const busy = pool.run(new AbortController().signal, () => gate.promise)
  const obsolete = new AbortController()
  const read = (offset, controller) => visibleRange(store, '/shard', { offset, length: 2 }, controller, schedule)
  const centre = read(42)
  const neighbour = read(40)
  const left = read(4)
  const stale = read(6, obsolete)
  const right = read(8)
  await new Promise(resolve => setImmediate(resolve))
  obsolete.abort()
  await assert.rejects(stale, { name: 'AbortError' })
  assert.deepEqual(reads, [])
  gate.resolve()
  await busy
  const samples = await Promise.all([centre, neighbour, left, right])
  assert.deepEqual(samples.map(bytes => [...bytes]), [[42, 43], [40, 41], [4, 5], [8, 9]])
  assert.deepEqual(reads, [['/shard', 40, 4], ['/shard', 4, 2], ['/shard', 8, 2]])
})

test('shard batches stay within a pane and a MiB, skipping tiles abandoned before dispatch', async () => {
  const ranges = []
  const store = withInflightReadDeduplication({
    async getRange(_, range) {
      ranges.push(range)
      return undefined
    },
  })
  const obsolete = new AbortController()
  const otherPane = (_, read) => read()
  const size = 512 * 1024
  const read = (i, controller, schedule) =>
    visibleRange(store, '/a', { offset: i * size, length: size }, controller, schedule)
  const kept = [read(0), read(1), read(2), read(3, undefined, otherPane)]
  const cancelled = read(4, obsolete, otherPane)
  obsolete.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  await Promise.all(kept)
  assert.deepEqual(ranges, [
    { offset: 0, length: size * 2 },
    { offset: size * 2, length: size },
    { offset: size * 3, length: size },
  ])
})

test('abandoned adjacent ranges cancel their shared fetch, and short reads cannot populate tiles', async () => {
  const requests = []
  const store = withInflightReadDeduplication({
    async getRange(path, range, { signal }) {
      requests.push({ path, range, signal })
      if (path === '/short') return Uint8Array.of(1)
      if (path === '/empty') return undefined
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    },
  })
  const parts = [{ offset: 0, length: 3 }, { offset: 3, length: 5 }]
  const controller = new AbortController()
  const pending = parts.map(range => visibleRange(store, '/cancel', range, controller))
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await Promise.all(pending.map(read => assert.rejects(read, { name: 'AbortError' })))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].signal.aborted, true)
  await Promise.all(parts.map(range =>
    assert.rejects(visibleRange(store, '/short', range), /range length/)))
  assert.deepEqual(await Promise.all(parts.map(range =>
    visibleRange(store, '/empty', range))), [undefined, undefined])
})

test('cancels an obsolete consolidated metadata request', async () => {
  const controller = new AbortController()
  const store = {
    get(_path, options) {
      return new Promise((_, reject) => {
        options.signal.addEventListener(
          'abort',
          () => reject(options.signal.reason),
          { once: true },
        )
      })
    },
  }

  const opening = withOptionalConsolidatedMetadata(store, controller.signal)
  controller.abort(new DOMException('superseded', 'AbortError'))

  await assert.rejects(opening, { name: 'AbortError' })
})

test('coalesces concurrent reads across distinct abort signals and aborts underlying read only when every waiter aborts', async () => {
  let reads = 0
  let underlyingSignal = null
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const store = {
    async get(_path, options) {
      reads++
      underlyingSignal = options?.signal ?? null
      await gate
      return new Uint8Array([reads])
    },
  }
  const deduplicated = withInflightReadDeduplication(store)
  const firstCaller = new AbortController()
  const secondCaller = new AbortController()

  const first = deduplicated.get('/0', { signal: firstCaller.signal })
  const second = deduplicated.get('/0', { signal: secondCaller.signal })

  // Cancelling one tile must not cancel the shared fetch needed by the other.
  firstCaller.abort(new DOMException('tile 1 cancelled', 'AbortError'))
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(underlyingSignal?.aborted, false)

  release()
  assert.deepEqual(await second, new Uint8Array([1]))
  assert.equal(reads, 1)

  // Cancelling every waiter aborts the underlying store read.
  const cancelA = new AbortController()
  const cancelB = new AbortController()
  let abortedReadSignal = null
  const cancellable = withInflightReadDeduplication({
    get(_path, options) {
      abortedReadSignal = options?.signal ?? null
      return new Promise((_, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(options.signal.reason),
          { once: true },
        )
      })
    },
  })
  const readA = cancellable.get('/1', { signal: cancelA.signal })
  const readB = cancellable.get('/1', { signal: cancelB.signal })
  cancelA.abort(new DOMException('a cancelled', 'AbortError'))
  assert.equal(abortedReadSignal?.aborted, false)
  cancelB.abort(new DOMException('b cancelled', 'AbortError'))
  assert.equal(abortedReadSignal?.aborted, true)
  await assert.rejects(readA, { name: 'AbortError' })
  await assert.rejects(readB, { name: 'AbortError' })
})
