import assert from 'node:assert/strict'
import test from 'node:test'
import {
  layoutTranslatedBlocks,
  mosaicTileShape,
  spatialTransformMm,
  translatedMosaicId,
  translatedMosaicVolumeId,
} from '../src/mosaic_layout.ts'
import { mosaicSamplingWindow } from '../src/mosaic_composite.ts'

test('gives each store set and pyramid level an independent cache identity', () => {
  const chunksEightAndNine = translatedMosaicId(['chunk-8', 'chunk-9'])
  const chunksEightAndTen = translatedMosaicId(['chunk-8', 'chunk-10'])

  assert.notEqual(chunksEightAndNine, chunksEightAndTen)
  assert.notEqual(
    translatedMosaicVolumeId(chunksEightAndNine, 3),
    translatedMosaicVolumeId(chunksEightAndNine, 6),
  )
  assert.equal(
    translatedMosaicId(['a|b', 'c']),
    'translated-mosaic:3:a|b|1:c',
  )
})

test('composes dataset and multiscale transforms into X/Y/Z millimetres', () => {
  assert.deepEqual(
    spatialTransformMm(
      [
        [
          { type: 'scale', scale: [1, 1, 2, 3, 4] },
          { type: 'translation', translation: [0, 0, 10, 20, 30] },
        ],
        [{ type: 'translation', translation: [0, 0, 1, 2, 3] }],
      ],
      [1, 1, 0.001, 0.001, 0.001],
    ),
    { spacing: [0.004, 0.003, 0.002], translation: [0.033, 0.022, 0.011] },
  )
})

test('places translated stores in one voxel grid', () => {
  const layout = layoutTranslatedBlocks([
    { id: 'left', shape: [4, 3, 2], spacing: [0.5, 1, 2], translation: [10, 20, 30] },
    { id: 'right', shape: [2, 3, 2], spacing: [0.5, 1, 2], translation: [12, 20, 30] },
  ])
  assert.deepEqual(layout.worldOrigin, [10, 20, 30])
  assert.deepEqual(layout.shape, [6, 3, 2])
  assert.deepEqual(layout.blocks.map((block) => block.voxelOrigin), [[0, 0, 0], [4, 0, 0]])
})

test('preserves fractional overlapping translations from DANDI chunks 8 and 9', () => {
  const layout = layoutTranslatedBlocks([
    {
      id: 'chunk-8',
      shape: [663, 32, 32],
      spacing: [0.164096, 0.232, 0.164096],
      translation: [0, 46.5836875, 254],
    },
    {
      id: 'chunk-9',
      shape: [663, 32, 32],
      spacing: [0.164096, 0.232, 0.164096],
      translation: [0, 53.2366875, 254],
    },
  ])
  assert.deepEqual(layout.shape, [663, 61, 32])
  assert.deepEqual(layout.worldOrigin, [0, 46.5836875, 254])
  assert.deepEqual(layout.blocks[0].voxelOrigin, [0, 0, 0])
  assert.ok(Math.abs(layout.blocks[1].voxelOrigin[1] - 28.6767241379) < 1e-9)
})

test('the off-centre LEC view can draw its L2 centre without the adjacent native row', () => {
  const shape = [10593, 512, 512]
  const spacing = [0.010256, 0.0145, 0.010256]
  const { blocks } = layoutTranslatedBlocks([
    { id: 'first', shape, spacing, translation: [0, 0, 0] },
    { id: 'seventh', shape, spacing, translation: [0, 6 * 6.653, 0] },
  ])
  const [width, height, depth] = mosaicTileShape([128, 128, 128], blocks)
  assert.deepEqual([width, height, depth], [128, 64, 128])
  const centre = [7737, 2973, 256]
  const dims = [width, height, 1]
  const origin = centre.map((value, i) => Math.floor(value / dims[i]) * dims[i])
  const { sourceOrigin, sourceDims } =
    mosaicSamplingWindow(blocks[1].voxelOrigin, shape, origin, dims)
  assert.deepEqual(sourceOrigin, [7680, 191, 256])
  assert.deepEqual(sourceDims, [128, 65, 1])
  assert.equal(sourceOrigin[1] + sourceDims[1], 256)
})

test('unit conversion at a chunk boundary does not add a phantom voxel to the mosaic', () => {
  const grid = { shape: [64, 64, 64], spacing: [0.1, 0.1, 0.1] }
  const layout = layoutTranslatedBlocks([
    { id: 'a', ...grid, translation: [0, 0, 0] },
    { id: 'b', ...grid, translation: [6.400000000000001, 6.399999999999999, 0] },
  ])
  assert.deepEqual(layout.blocks[1].voxelOrigin, [64, 64, 0])
  assert.deepEqual(layout.shape, [128, 128, 64])
})
