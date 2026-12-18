import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import { AbortableTaskPool } from '../src/abortable_task_pool.ts'
import { DecodedChunkCache, withDecodedChunkCaching } from '../src/decoded_chunk_cache.ts'
import { readRegion } from '../src/region_reads.ts'
import {
  withInflightReadDeduplication,
  withOptionalConsolidatedMetadata,
} from '../src/zarr_store.ts'

const encoder = new TextEncoder()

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
