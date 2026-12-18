import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compositeMosaicBlocks,
  mosaicSamplingWindow,
} from '../src/mosaic_composite.ts'

test('samples a fractional voxel translation with linear interpolation', () => {
  const output = compositeMosaicBlocks([0, 0, 0], [3, 1, 1], 1, [
    {
      voxelOrigin: [0.5, 0, 0],
      shape: [2, 1, 1],
      outputLo: [0, 0, 0],
      outputHi: [3, 1, 1],
      sourceOrigin: [0, 0, 0],
      sourceDims: [2, 1, 1],
      bytes: Uint8Array.from([0, 100]),
    },
  ])
  assert.deepEqual([...output], [0, 50, 100])
})

test('averages overlapping translated stores instead of rejecting them', () => {
  const output = compositeMosaicBlocks([0, 0, 0], [5, 1, 1], 1, [
    {
      voxelOrigin: [0, 0, 0],
      shape: [3, 1, 1],
      outputLo: [0, 0, 0],
      outputHi: [3, 1, 1],
      sourceOrigin: [0, 0, 0],
      sourceDims: [3, 1, 1],
      bytes: Uint8Array.from([10, 10, 10]),
    },
    {
      voxelOrigin: [1.5, 0, 0],
      shape: [3, 1, 1],
      outputLo: [1, 0, 0],
      outputHi: [5, 1, 1],
      sourceOrigin: [0, 0, 0],
      sourceDims: [3, 1, 1],
      bytes: Uint8Array.from([30, 30, 30]),
    },
  ])
  assert.deepEqual([...output], [10, 20, 20, 30, 30])
})

test('blends uint16 overlap in little-endian voxel order', () => {
  const first = new Uint8Array(2)
  const second = new Uint8Array(2)
  new DataView(first.buffer).setUint16(0, 1000, true)
  new DataView(second.buffer).setUint16(0, 3000, true)
  const output = compositeMosaicBlocks([0, 0, 0], [1, 1, 1], 2, [
    {
      voxelOrigin: [0, 0, 0],
      shape: [1, 1, 1],
      outputLo: [0, 0, 0],
      outputHi: [1, 1, 1],
      sourceOrigin: [0, 0, 0],
      sourceDims: [1, 1, 1],
      bytes: first,
    },
    {
      voxelOrigin: [0, 0, 0],
      shape: [1, 1, 1],
      outputLo: [0, 0, 0],
      outputHi: [1, 1, 1],
      sourceOrigin: [0, 0, 0],
      sourceDims: [1, 1, 1],
      bytes: second,
    },
  ])
  assert.equal(new DataView(output.buffer).getUint16(0, true), 2000)
})

test('selects the three-row overlap for real DANDI chunk 9 at L6', () => {
  assert.deepEqual(
    mosaicSamplingWindow(
      [0, 28.676724137931036, 0],
      [663, 32, 32],
      [0, 0, 0],
      [663, 61, 32],
    ),
    {
      outputLo: [0, 29, 0],
      outputHi: [663, 61, 32],
      sourceOrigin: [0, 0, 0],
      sourceDims: [663, 32, 32],
    },
  )
})

test('does not read the next native chunk for an aligned tile or the last slice of a slab', () => {
  const window = mosaicSamplingWindow(
    [128, 0, 0],
    [512, 512, 256],
    [256, 128, 127],
    [128, 128, 1],
  )
  assert.deepEqual(window.sourceOrigin, [128, 128, 127])
  assert.deepEqual(window.sourceDims, [128, 128, 1])
})

test('keeps the second interpolation sample only on translated axes', () => {
  const block = { voxelOrigin: [0, 0.25, 0], shape: [5, 4, 3] }
  const origin = [1, 1, 1]
  const dims = [2, 2, 1]
  const window = mosaicSamplingWindow(block.voxelOrigin, block.shape, origin, dims)
  assert.deepEqual(window.sourceOrigin, [1, 0, 1])
  assert.deepEqual(window.sourceDims, [2, 3, 1])
  const result = compositeMosaicBlocks(origin, dims, 1, [{
    ...block,
    ...window,
    bytes: Uint8Array.from([0, 4, 40, 44, 80, 84]),
  }])
  assert.deepEqual([...result], [30, 34, 70, 74])
})

test('uint16 tiles preserve a trilinear ramp across a strip overlap and native chunk seams', () => {
  const shape = [130, 8, 4]
  const origins = [[0, 0, 0], [0.25, 3.5, 0.5]]
  const ramp = (store, x, y, z) => 1000 + 200 * store + 8 * x + 16 * y + 32 * z
  const row = []
  for (let left = 0; left < shape[0]; left += 64) {
    const origin = [left, 5, 2]
    const dims = [Math.min(64, shape[0] - left), 1, 1]
    const blocks = origins.map((voxelOrigin, store) => {
      const window = mosaicSamplingWindow(voxelOrigin, shape, origin, dims)
      const [x, y, z] = window.sourceOrigin
      const [width, height, depth] = window.sourceDims
      const samples = new Uint16Array(width * height * depth)
      let index = 0
      for (let k = 0; k < depth; k++) {
        for (let j = 0; j < height; j++) {
          for (let i = 0; i < width; i++) {
            samples[index++] = ramp(store, x + i, y + j, z + k)
          }
        }
      }
      return { ...window, shape, voxelOrigin, bytes: new Uint8Array(samples.buffer) }
    })
    const output = compositeMosaicBlocks(origin, dims, 2, blocks)
    row.push(...new Uint16Array(output.buffer))
  }
  const expected = Array.from({ length: shape[0] }, (_, x) =>
    (ramp(0, x, 5, 2) + ramp(1, Math.max(0, x - 0.25), 1.5, 1.5)) / 2,
  )
  assert.deepEqual(row, expected)
})
