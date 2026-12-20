import assert from 'node:assert/strict'
import test from 'node:test'
import { DecodedChunkCache, withDecodedChunkCaching } from '../src/decoded_chunk_cache.ts'

function volume(cache, Type, namespace, offset = 0) {
  const reads = []
  const sample = (x, y, z) => (offset + z * 97 + y * 7 + x) % (Type === Uint16Array ? 65536 : 256)
  const array = withDecodedChunkCaching({
    shape: [133, 5, 7],
    chunks: [128, 3, 4],
    dtype: Type === Uint16Array ? 'uint16' : 'uint8',
    async getChunk([k, j, i]) {
      reads.push([k, j, i])
      const data = new Type(128 * 3 * 4 + 2).subarray(2)
      for (let n = 0; n < data.length; n++) {
        data[n] = sample(i * 4 + n % 4, j * 3 + Math.floor(n / 4) % 3, k * 128 + Math.floor(n / 12))
      }
      return { data, shape: [128, 3, 4], stride: [12, 4, 1] }
    },
  }, { cache, namespace })
  async function plane(z, signal = new AbortController().signal) {
    for (const y of [0, 3]) {
      for (const x of [0, 4]) {
        const w = Math.min(4, 7 - x)
        const h = Math.min(3, 5 - y)
        const data = await cache.neighbours.read(array, {
          texOrigin: [x, y, z], texDims: [w, h, 1], displayTile: { x: x / 4, y: y / 3 },
          bytesPerVoxel: Type.BYTES_PER_ELEMENT, normalAxis: 2,
        }, signal)
        const expected = Type.from({ length: w * h }, (_, i) => sample(x + i % w, y + Math.floor(i / w), z))
        assert.deepEqual(new Type(data.buffer, data.byteOffset, w * h), expected)
        assert.equal(data.buffer.byteLength, expected.byteLength)
        data.fill(0)
      }
    }
  }
  return { reads, plane, array }
}

for (const Type of [Uint8Array, Uint16Array]) {
  test(`nearby ${Type.name} slices survive decoded eviction, including clipped edges and depth boundaries`, async () => {
    const step = Type.BYTES_PER_ELEMENT
    const cache = new DecodedChunkCache(4096 * step)
    const { plane, reads } = volume(cache, Type, 'first')
    await plane(125)
    const misses = cache.misses
    assert.equal(cache.neighbours.byteLength, 5 * 7 * 5 * step)
    assert.ok(cache.byteLength <= 4096 * step)
    // plane() writes zeros into every returned buffer, including on misses.
    await plane(125)
    await plane(127)
    await plane(123)
    assert.equal(cache.misses, misses)
    assert.deepEqual(reads.map(r => r[0]), [0, 0, 0, 0])
    await plane(128)
    assert.deepEqual(reads.map(r => r[0]), [0, 0, 0, 0, 1, 1, 1, 1])
    assert.ok(cache.neighbours.byteLength <= 256 * step)
    await plane(130)
    assert.equal(reads.length, 8)
    await plane(132)
    await assert.rejects(plane(131, AbortSignal.abort()), { name: 'AbortError' })
    assert.ok(cache.byteLength <= 4096 * step)
    const next = volume(cache, Type, 'next', 33)
    await next.plane(132)
    assert.equal(next.reads.length, 4)
    await plane(132)
  })
}

test('small working sets, oversized planes, 3D bricks and unaligned tiles take the ordinary path', async () => {
  const req = { texOrigin: [0, 0, 2], texDims: [4, 3, 1], bytesPerVoxel: 1, displayTile: { x: 0, y: 0 }, normalAxis: 2 }
  const cache = new DecodedChunkCache(4096)
  const { array, reads } = volume(cache, Uint8Array, 'fallback')
  const { signal } = new AbortController()
  for (const budget of [1024, 8192]) {
    assert.equal(await new DecodedChunkCache(budget).neighbours.read(array, req, signal), undefined)
  }
  for (const extra of [
    { texOrigin: [1, 0, 2] }, { texDims: [4, 3, 2] }, { displayTile: undefined },
    { texOrigin: [0, 0, 1.5] }, { texOrigin: [0, 0, 133] }, { normalAxis: 1 },
  ]) {
    assert.equal(await cache.neighbours.read(array, { ...req, ...extra }, signal), undefined)
  }
  assert.deepEqual(reads, [])
})

test('interleaved levels retain their own nearby pixels and share a fixed byte allowance', async () => {
  const cache = new DecodedChunkCache(4096)
  const first = volume(cache, Uint8Array, 'first')
  const second = volume(cache, Uint8Array, 'second', 40)
  // The clipped first and last slices occupy three planes each.
  await first.plane(0)
  await second.plane(132)
  await first.plane(2)
  await second.plane(130)
  assert.equal(first.reads.length, 4)
  assert.equal(second.reads.length, 4)
  await first.plane(65)
  assert.ok(cache.neighbours.byteLength <= 256)
  assert.ok(cache.byteLength <= 4096)
  await second.plane(131)
})

test('an aborted decode never publishes pixels and non-contiguous chunks fall back only once', async () => {
  const cache = new DecodedChunkCache(4096)
  const { array } = volume(cache, Uint8Array, 'strides')
  const gate = Promise.withResolvers()
  const controller = new AbortController()
  let reads = 0
  const changing = {
    shape: array.shape, chunks: array.chunks, dtype: array.dtype,
    async getChunk(coords) {
      const chunk = await array.getChunk(coords)
      if (++reads === 1) {
        await gate.promise
        return chunk
      }
      return { ...chunk, stride: [1, 128, 384] }
    },
  }
  const read = signal => cache.neighbours.read(changing, {
    texOrigin: [0, 0, 2], texDims: [4, 3, 1], bytesPerVoxel: 1, normalAxis: 2, displayTile: { x: 0, y: 0 },
  }, signal)
  const pending = read(controller.signal)
  controller.abort()
  gate.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cache.neighbours.byteLength, 0)
  const { signal } = new AbortController()
  assert.equal(await read(signal), undefined)
  assert.equal(await read(signal), undefined)
  assert.equal(reads, 2)
})
