import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import { withDecoderPreload } from '../src/decoder_preload.ts'
import { DecodedChunkCache, withDecodedChunkCaching } from '../src/decoded_chunk_cache.ts'
import { withOptionalConsolidatedMetadata } from '../src/zarr_store.ts'

const encode = value => new TextEncoder().encode(JSON.stringify(value))

function observeLoader(t, key, load) {
  const original = zarr.registry.get(key)
  zarr.registry.set(key, () => load(original))
  t.after(() => zarr.registry.set(key, original))
}

test('a native miss starts Blosc during the first read, once across consolidated arrays', async t => {
  const compressor = { id: 'blosc', cname: 'lz4', clevel: 5, shuffle: 1, blocksize: 0 }
  const codec = await zarr.registry.get('numcodecs.blosc')()
  const samples = Uint8Array.from({ length: 1024 }, (_, i) => i % 251)
  const packed = await codec.fromConfig(compressor).encode(samples)
  const array = {
    zarr_format: 2, shape: [1024], chunks: [1024], dtype: '|u1',
    compressor, fill_value: 0, order: 'C', filters: null,
  }
  const events = []
  const body = Promise.withResolvers()
  observeLoader(t, 'numcodecs.blosc', load => {
    events.push('loader')
    return load()
  })
  const store = await withOptionalConsolidatedMetadata({
    async get(path) {
      events.push(path)
      if (path === '/.zmetadata') {
        return encode({
          zarr_consolidated_format: 1,
          metadata: {
            'a/.zarray': array,
            'a/.zattrs': {},
            'b/.zarray': array,
            'b/.zattrs': {},
            'plain/.zarray': { ...array, compressor: null },
            'plain/.zattrs': {},
          },
        })
      }
      if (path === '/plain/0') return samples
      if (path === '/a/0' || path === '/b/0') return body.promise
      throw new Error(`Unexpected read of ${path}`)
    },
  })
  const root = zarr.root(withDecoderPreload(store))
  const open = name => zarr.open(root.resolve(name), { kind: 'array' })
  const [a, b, plain] = await Promise.all(['a', 'b', 'plain'].map(open))
  assert.deepEqual((await plain.getChunk([0])).data, samples)
  const cache = new DecodedChunkCache(4096)
  const cached = withDecodedChunkCaching(a, { cache, namespace: 'a' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(cached.getChunk([0], { signal: controller.signal }), { name: 'AbortError' })
  assert.deepEqual(events, ['/.zmetadata', '/plain/0'])
  const pending = [cached.getChunk([0]), b.getChunk([0])]
  await Promise.resolve()
  assert.deepEqual(events, ['/.zmetadata', '/plain/0', '/a/0', '/b/0', 'loader'])
  body.resolve(packed)
  for (const chunk of await Promise.all(pending)) assert.deepEqual(chunk.data, samples)
  const completed = events.length
  assert.deepEqual((await cached.getChunk([0])).data, samples)
  assert.equal(events.length, completed)
})

test('concurrent opens of a synchronous root array retain a hint for either reader', async t => {
  const store = withDecoderPreload(new Map([['/.zarray', encode({
    zarr_format: 2, shape: [4], chunks: [4], dtype: '|u1',
    compressor: { id: 'zstd', level: 3 }, fill_value: 83, order: 'C', filters: null,
  })]]))
  let calls = 0
  observeLoader(t, 'numcodecs.zstd', load => {
    calls++
    return load()
  })
  // The first open only inspects metadata. The second must still warm the
  // decoder, including after probing missing v3 metadata on a synchronous map.
  await assert.rejects(zarr.open.v3(store, { kind: 'array' }), zarr.NotFoundError)
  const [first, second] = await Promise.all([zarr.open(store), zarr.open(store)])
  assert.deepEqual(first.shape, [4])
  assert.equal(calls, 0)
  const chunk = await second.getChunk([0])
  assert.deepEqual(chunk.data, Uint8Array.of(83, 83, 83, 83))
  assert.equal(calls, 1)
})

test('a sharded v3 array starts its inner decoder before the shard index arrives', async t => {
  const calls = []
  const index = Promise.withResolvers()
  const bytes = { name: 'bytes', configuration: { endian: 'little' } }
  observeLoader(t, 'zstd', load => {
    calls.push('zstd')
    return load()
  })
  const store = withDecoderPreload({
    async get(path) {
      if (path !== '/image/0/zarr.json') return undefined
      return encode({
        zarr_format: 3, node_type: 'array', data_type: 'uint8', shape: [8],
        fill_value: 13, attributes: {},
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [8] } },
        chunk_key_encoding: { name: 'default' },
        codecs: [{
          name: 'sharding_indexed',
          configuration: {
            chunk_shape: [4],
            codecs: [bytes, { name: 'zstd', configuration: { level: 3 } }],
            index_codecs: [bytes],
          },
        }],
      })
    },
    async getRange(path, range) {
      calls.push([path, range])
      return index.promise
    },
  })
  const array = await zarr.open(zarr.root(store).resolve('image/0'), { kind: 'array' })
  assert.deepEqual(calls, [])
  const pending = array.getChunk([0])
  await Promise.resolve()
  assert.deepEqual(calls, ['zstd'])
  index.resolve(undefined)
  assert.deepEqual((await pending).data, Uint8Array.of(13, 13, 13, 13))
  assert.deepEqual(calls, ['zstd', ['/image/0/c/0', { suffixLength: 32 }]])
})

test('a failed speculative import leaves normal decoding in charge', async t => {
  const loader = await zarr.registry.get('lz4')()
  const bytes = Uint8Array.of(6, 9, 5, 1)
  const packed = await loader.fromConfig({ acceleration: 1 }).encode(bytes)
  let attempts = 0
  observeLoader(t, 'lz4', async load => {
    if (++attempts === 1) throw new Error('temporary failure')
    return load()
  })
  const store = withDecoderPreload({
    async get(path) {
      if (path === '/0/c/0') return packed
      if (path !== '/0/zarr.json') return undefined
      return encode({
        zarr_format: 3, node_type: 'array', data_type: 'uint8', shape: [4],
        fill_value: 0, attributes: {},
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [4] } },
        chunk_key_encoding: { name: 'default' },
        codecs: [{ name: 'lz4', configuration: { acceleration: 1 } }],
      })
    },
  })
  const array = await zarr.open(zarr.root(store).resolve('0'), { kind: 'array' })
  assert.deepEqual((await array.getChunk([0])).data, bytes)
  assert.equal(attempts, 2)
})
