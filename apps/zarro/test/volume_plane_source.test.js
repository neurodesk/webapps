import assert from 'node:assert/strict'
import test from 'node:test'
import {
  VolumePlaneSource,
  planeTileSamples,
  planeViewportExportGeometry,
  windowFor,
} from '../src/volume_plane_source.ts'

const levels = [
  { level: 0, shape: [8, 6, 4], spacing: [1, 2, 3] },
  { level: 1, shape: [4, 3, 2], spacing: [2, 4, 6] },
]

function mockVolume(calls) {
  return {
    levels,
    datatypeCode: 2,
    fetchChunk: async (request) => {
      calls.push(request)
      const count = request.texDims.reduce((product, size) => product * size, 1)
      return Uint8Array.from({ length: count }, (_, index) => index)
    },
  }
}

test('maps native tiles into all three orthogonal volume planes', async () => {
  const cases = [
    {
      plane: 'axial',
      index: 2,
      tile: 3,
      manifest: [8, 12],
      origin: [4, 4, 2],
      dimensions: [4, 2, 1],
    },
    {
      plane: 'sagittal',
      index: 3,
      tile: 1,
      manifest: [6, 6],
      origin: [3, 4, 0],
      dimensions: [1, 2, 4],
    },
    {
      plane: 'coronal',
      index: 4,
      tile: 1,
      manifest: [8, 12],
      origin: [4, 4, 0],
      dimensions: [4, 1, 4],
    },
  ]

  for (const expected of cases) {
    const calls = []
    const source = new VolumePlaneSource(mockVolume(calls), {
      id: expected.plane,
      name: expected.plane,
      plane: expected.plane,
      index: expected.index,
      window: [0, 255],
      tileSize: 4,
    })
    assert.deepEqual(
      [source.manifest.width, source.manifest.height],
      expected.manifest,
    )
    const level = source.manifest.levels[0]
    const tile = level.tiles[expected.tile]
    const tileSamples = await source.fetchTileSamples(level, tile, [0])
    assert.deepEqual(calls[0].texOrigin, expected.origin)
    assert.deepEqual(calls[0].texDims, expected.dimensions)
    assert.ok(tileSamples.samples instanceof Uint8Array)
    assert.equal(tileSamples.samples.length, tile.width * tile.height)
    assert.equal(tileSamples.planes, 1)
  }
})

test('an incomplete assembly releases plane buffers without changing the grid on a revisit', async () => {
  const calls = []
  const volume = mockVolume(calls)
  let opens = 0
  volume.planeCache = {
    open() {
      const stored = ++opens > 1
      return {
        read: async tile => stored ? new Uint8Array(tile.width * tile.height).fill(42) : null,
        record() {},
      }
    },
  }
  const source = new VolumePlaneSource(volume, {
    id: 'revisit', name: 'revisit', plane: 'axial', index: 2, window: [0, 255], tileSize: 4,
  })
  const level = source.manifest.levels[0]
  await source.fetchTileSamples(level, level.tiles[0], [0])
  assert.equal(source.usedPlaneCache(0), false)
  source.releasePlaneBuffers()
  assert.equal(source.usedPlaneCache(0), false)
  assert.equal(source.usedPlaneCache(1), false)
  const next = await source.fetchTileSamples(level, level.tiles[1], [0])
  assert.equal(next.samples[0], 42)
  assert.equal(source.usedPlaneCache(0), true)
  assert.equal(opens, 2)
  assert.equal(calls.length, 1)
})

test('maps one anatomical plane consistently across pyramid levels', async () => {
  const calls = []
  const source = new VolumePlaneSource(mockVolume(calls), {
    id: 'axial-levels',
    name: 'axial levels',
    plane: 'axial',
    index: 3,
    window: [0, 255],
    tileSize: 4,
  })
  const level = source.manifest.levels[1]
  await source.fetchTileSamples(level, level.tiles[0], [0])

  assert.equal(calls[0].texOrigin[2], 1)
  assert.equal(level.downsample, 2)
})

test('a DANDI overview tile reads a single native column at the requested level and slice', async () => {
  const calls = []
  const volume = {
    ...mockVolume(calls),
    levels: [
      { level: 0, shape: [1325, 581, 64], spacing: [1, 1.414, 1] },
      { level: 1, shape: [663, 291, 32], spacing: [2, 2.828, 2] },
    ],
    tileShapes: [[64, 64, 64], [32, 32, 32]],
  }
  const source = new VolumePlaneSource(volume, {
    id: 'overview',
    name: 'overview',
    plane: 'axial',
    index: 32,
    window: [0, 255],
  })
  for (const level of source.manifest.levels) {
    const center = level.tiles[4 * level.columns + 10]
    await source.fetchTileSamples(level, center, [0])
    const edge = level.tiles.at(-1)
    await source.fetchTileSamples(level, edge, [0])
  }
  assert.deepEqual(calls.map(({ texOrigin, texDims }) => [texOrigin, texDims]), [
    [[640, 256, 32], [64, 64, 1]],
    [[1280, 576, 32], [45, 5, 1]],
    [[320, 128, 16], [32, 32, 1]],
    [[640, 288, 16], [23, 3, 1]],
  ])
})

test('adjacent slices share only matching tile rectangles, retaining their own pixels and window', async () => {
  const calls = []
  const volume = mockVolume(calls)
  const slice = (index, tileSize = 4) => new VolumePlaneSource(volume, {
    id: String(index),
    name: 'section',
    plane: 'axial',
    index,
    tileSize,
    window: [index, 200],
  })
  const first = slice(1)
  const next = slice(2)
  const grid = first.manifest.levels[0].tiles
  const level = next.manifest.levels[0]
  assert.equal(level.tiles, grid)
  assert.throws(() => { grid[3].width = 1 }, TypeError)
  assert.throws(() => grid.pop(), TypeError)
  assert.notEqual(first.manifest.levels[0], level)
  assert.notEqual(first.manifest.channelInfo, next.manifest.channelInfo)
  assert.equal(next.manifest.channelInfo[0].window.calMin, 2)
  assert.deepEqual(grid.at(-1), { x: 1, y: 1, width: 4, height: 2 })
  const other = slice(2, 5).manifest.levels[0]
  assert.notEqual(other.tiles, grid)
  assert.deepEqual(other.tiles.at(-1), { x: 1, y: 1, width: 3, height: 1 })
  await first.fetchTileSamples(first.manifest.levels[0], grid[3], [0])
  first.dispose()
  await next.fetchTileSamples(level, grid[3], [0])
  assert.deepEqual(calls.map(call => call.texOrigin), [[4, 4, 1], [4, 4, 2]])
})

test('batching a cached slice preserves the other levels and its normal coordinate', async () => {
  const calls = []
  const volume = {
    ...mockVolume(calls),
    levels: [512, 256, 128].map((n, level) => ({
      level,
      shape: [n, n, 32 / 2 ** level],
      spacing: [2 ** level, 2 ** level, 2 ** level],
    })),
    tileShapes: [[128, 128, 32], [64, 64, 16], [32, 32, 8]],
  }
  const source = new VolumePlaneSource(volume, {
    id: 'next-slice',
    name: 'next slice',
    plane: 'axial',
    index: 31,
    window: [0, 255],
    cachedLevel: 1,
  })
  const pyramid = source.manifest.levels
  const native = new VolumePlaneSource(volume, {
    id: 'native',
    name: 'native',
    plane: 'axial',
    index: 30,
    window: [0, 255],
  }).manifest.levels
  assert.equal(native[0].tiles, pyramid[0].tiles)
  assert.notEqual(native[1].tiles, pyramid[1].tiles)
  assert.equal(native[1].tiles.length, 16)
  assert.equal(native[2].tiles, pyramid[2].tiles)
  assert.deepEqual(pyramid.map((level) => level.tiles.length), [16, 1, 16])
  await source.fetchTileSamples(pyramid[1], pyramid[1].tiles[0], [0])
  assert.deepEqual(calls[0].texOrigin, [0, 0, 15])
  assert.deepEqual(calls[0].texDims, [256, 256, 1])
})

test('serves uint16 voxels unwindowed as raw-gray samples', () => {
  const values = new Uint16Array([0, 100, 4095, 65535])
  const bytes = new Uint8Array(values.buffer)
  const tile = planeTileSamples(bytes, 2, 2, 2)
  assert.ok(tile.samples instanceof Uint16Array)
  assert.deepEqual([...tile.samples], [0, 100, 4095, 65535])
  assert.equal(tile.bitsStored, 16)
  assert.equal(tile.planes, 1)
  assert.notEqual(tile.samples.buffer, bytes.buffer)
})

test('copies voxels that start at an odd byte offset', () => {
  const backing = new Uint8Array(9)
  const view = new Uint8Array(backing.buffer, 1, 8)
  view.set([1, 0, 2, 0, 3, 0, 4, 1])
  const tile = planeTileSamples(view, 2, 4, 1)
  assert.deepEqual([...tile.samples], [1, 2, 3, 260])
})

test('rejects a tile with the wrong byte count', () => {
  assert.throws(
    () => planeTileSamples(new Uint8Array(6), 2, 2, 2),
    /returned 6 bytes; expected 8/,
  )
})

test('states one gray channel with the initial window for GPU windowing', () => {
  const source = new VolumePlaneSource(
    { ...mockVolume([]), datatypeCode: 512 },
    {
      id: 'u16',
      name: 'u16 axial',
      plane: 'axial',
      index: 0,
      window: [100, 3000],
      tileSize: 4,
    },
  )
  assert.equal(source.manifest.dtype, 'uint16')
  assert.deepEqual(source.manifest.channelInfo, [{
    name: 'u16 axial',
    colormap: 'gray',
    window: { calMin: 100, calMax: 3000 },
    active: true,
  }])
  for (const level of source.manifest.levels) {
    assert.equal(level.codec, 'raw-gray')
    assert.equal(level.bitsStored, 16)
  }
})

test('returns no planes when no channel is visible', async () => {
  const calls = []
  const source = new VolumePlaneSource(mockVolume(calls), {
    id: 'hidden',
    name: 'hidden',
    plane: 'axial',
    index: 0,
    window: [0, 255],
    tileSize: 4,
  })
  const level = source.manifest.levels[0]
  const tile = await source.fetchTileSamples(level, level.tiles[0], [])
  assert.equal(tile.planes, 0)
  assert.equal(calls.length, 0)
})

test('widens an empty window to one stored step', () => {
  assert.deepEqual(windowFor([40, 40]), { calMin: 40, calMax: 41 })
  assert.deepEqual(windowFor([40, 30]), { calMin: 40, calMax: 41 })
  assert.deepEqual(windowFor([0, 610]), { calMin: 0, calMax: 610 })
})

test('maps every zoomed NVSlide plane to a cropped 3D NIfTI geometry', () => {
  const cases = [
    {
      plane: 'axial',
      baseNormalIndex: 30,
      manifestWidth: 100,
      manifestHeight: 80,
      slideBounds: { minX: 20, maxX: 60, minY: 16, maxY: 48 },
      origin: [10, 8, 9],
    },
    {
      plane: 'sagittal',
      baseNormalIndex: 50,
      manifestWidth: 80,
      manifestHeight: 60,
      slideBounds: { minX: 16, maxX: 48, minY: 12, maxY: 36 },
      origin: [15, 8, 6],
    },
    {
      plane: 'coronal',
      baseNormalIndex: 40,
      manifestWidth: 100,
      manifestHeight: 60,
      slideBounds: { minX: 20, maxX: 60, minY: 12, maxY: 36 },
      origin: [10, 12, 6],
    },
  ]

  for (const expected of cases) {
    const geometry = planeViewportExportGeometry({
      plane: expected.plane,
      level: {
        level: 1,
        shape: [50, 40, 30],
        spacing: [2, 4, 6],
      },
      baseShape: [100, 80, 60],
      baseNormalIndex: expected.baseNormalIndex,
      manifestWidth: expected.manifestWidth,
      manifestHeight: expected.manifestHeight,
      slideBounds: expected.slideBounds,
    })

    assert.deepEqual(geometry.origin, expected.origin)
    assert.deepEqual(geometry.shape, [20, 16, 12])
    assert.deepEqual(geometry.spacing, [2, 4, 6])
    assert.equal(geometry.level, 1)
  }
})

test('clamps an NVSlide pane export to the source extent', () => {
  const geometry = planeViewportExportGeometry({
    plane: 'coronal',
    level: {
      level: 0,
      shape: [10, 8, 6],
      spacing: [1, 1, 1],
    },
    baseShape: [10, 8, 6],
    baseNormalIndex: 7,
    manifestWidth: 10,
    manifestHeight: 6,
    slideBounds: {
      minX: -100,
      maxX: 100,
      minY: -100,
      maxY: 100,
    },
  })

  assert.deepEqual(geometry.origin, [0, 0, 0])
  assert.deepEqual(geometry.shape, [10, 8, 6])
})

test('forwards the NVSlide tile signal to the volume request', async () => {
  let requestSignal
  const volume = {
    levels,
    datatypeCode: 2,
    fetchChunk: (request) => {
      requestSignal = request.signal
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason))
      })
    },
  }
  const source = new VolumePlaneSource(volume, {
    id: 'cancel',
    name: 'cancel',
    plane: 'axial',
    index: 0,
    window: [0, 255],
  })
  const level = source.manifest.levels[0]
  const controller = new AbortController()
  const pending = source.fetchTileSamples(level, level.tiles[0], [0], controller.signal)
  controller.abort()

  await assert.rejects(pending)
  assert.equal(requestSignal, controller.signal)
})
