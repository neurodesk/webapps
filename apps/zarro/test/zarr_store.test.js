import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import {
  withInflightReadDeduplication,
  withOptionalConsolidatedMetadata,
} from '../src/zarr_store.ts'

const encoder = new TextEncoder()

function metadataDocument() {
  return encoder.encode(
    JSON.stringify({
      zarr_consolidated_format: 1,
      metadata: {
        '.zgroup': { zarr_format: 2 },
        '.zattrs': { multiscales: [] },
        '0/.zarray': {
          zarr_format: 2,
          shape: [1],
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
