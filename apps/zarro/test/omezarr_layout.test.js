import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import {
  axesFromMultiscale,
  buildZarrRegionSelection,
  bytesFromZarrView,
  formatOmezarrLoadError,
  hasScaleTransform,
  resolveOmezarrAxisLayout,
  resolvePyramidLevelSpacings,
  spatialDimensions,
} from '../src/omezarr_layout.ts'
import { spatialTransformMm } from '../src/mosaic_layout.ts'

const encoder = new TextEncoder()

function writeUint16Bytes(values, endian = 'little') {
  const buffer = new ArrayBuffer(values.length * 2)
  const view = new DataView(buffer)
  const little = endian === 'little'
  for (let i = 0; i < values.length; i++) {
    view.setUint16(i * 2, values[i], little)
  }
  return new Uint8Array(buffer)
}

function makeV2OrderStore({ shape, chunks, order, dtype = '<u2', values }) {
  const store = new Map()
  store.set(
    '/.zarray',
    encoder.encode(
      JSON.stringify({
        zarr_format: 2,
        shape,
        chunks,
        dtype,
        compressor: null,
        fill_value: 0,
        order,
        filters: null,
        dimension_separator: '/',
      }),
    ),
  )
  // Single-chunk synthetic store for exact voxel verification across C and F order.
  const [d0, d1, d2] = shape
  const ordered = new Uint16Array(d0 * d1 * d2)
  let out = 0
  if (order === 'C') {
    for (let i = 0; i < d0; i++) {
      for (let j = 0; j < d1; j++) {
        for (let k = 0; k < d2; k++) {
          ordered[out++] = values(i, j, k)
        }
      }
    }
  } else {
    for (let k = 0; k < d2; k++) {
      for (let j = 0; j < d1; j++) {
        for (let i = 0; i < d0; i++) {
          ordered[out++] = values(i, j, k)
        }
      }
    }
  }
  store.set('/0/0/0', writeUint16Bytes(ordered, dtype.startsWith('>') ? 'big' : 'little'))
  return store
}

function makeV3TransposeStore({ shape, chunks, transposeOrder, values, dtype = 'uint16' }) {
  const store = new Map()
  store.set(
    '/zarr.json',
    encoder.encode(
      JSON.stringify({
        zarr_format: 3,
        node_type: 'array',
        shape,
        data_type: dtype,
        chunk_grid: { name: 'regular', configuration: { chunk_shape: chunks } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        fill_value: 0,
        codecs: [
          { name: 'transpose', configuration: { order: transposeOrder } },
          { name: 'bytes', configuration: { endian: 'little' } },
        ],
      }),
    ),
  )
  // Fill in the transposed disk order matching TransposeCodec(order=transposeOrder).
  const transposedShape = transposeOrder.map((axis) => shape[axis])
  const total = shape.reduce((acc, dim) => acc * dim, 1)
  const raw = dtype === 'uint16' ? new Uint16Array(total) : new Uint8Array(total)
  const coords = new Array(shape.length).fill(0)
  const diskCoords = new Array(shape.length).fill(0)
  for (let idx = 0; idx < total; idx++) {
    for (let d = 0; d < shape.length; d++) {
      coords[transposeOrder[d]] = diskCoords[d]
    }
    raw[idx] = values(...coords)
    for (let d = shape.length - 1; d >= 0; d--) {
      diskCoords[d]++
      if (diskCoords[d] < transposedShape[d]) break
      diskCoords[d] = 0
    }
  }
  const key = `/c/${shape.map(() => '0').join('/')}`
  store.set(
    key,
    dtype === 'uint16'
      ? writeUint16Bytes(raw, 'little')
      : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
  )
  return store
}

test('bytesFromZarrView matches ground truth for v2 C-order, v2 F-order big-endian, and v3 transpose chunks', async () => {
  const shape = [4, 5, 6]
  const valueAt = (z, y, x) => z * 1000 + y * 50 + x + 1
  const expected = new Uint16Array(4 * 5 * 6)
  let pos = 0
  for (let z = 0; z < 4; z++) {
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 6; x++) {
        expected[pos++] = valueAt(z, y, x)
      }
    }
  }

  const cArray = await zarr.open(
    zarr.root(makeV2OrderStore({ shape, chunks: shape, order: 'C', dtype: '<u2', values: valueAt })),
    { kind: 'array' },
  )
  const cView = await zarr.get(cArray, [zarr.slice(0, 4), zarr.slice(0, 5), zarr.slice(0, 6)])
  const cBytes = bytesFromZarrView(cView)
  assert.equal(cBytes.buffer, cView.data.buffer, 'C-order view uses zero-copy fast path')
  assert.deepEqual(new Uint16Array(cBytes.buffer, cBytes.byteOffset, cBytes.byteLength / 2), expected)

  const fArray = await zarr.open(
    zarr.root(makeV2OrderStore({ shape, chunks: shape, order: 'F', dtype: '>u2', values: valueAt })),
    { kind: 'array' },
  )
  const fView = await zarr.get(fArray, [zarr.slice(0, 4), zarr.slice(0, 5), zarr.slice(0, 6)])
  const fBytes = bytesFromZarrView(fView)
  assert.deepEqual(new Uint16Array(fBytes.buffer, fBytes.byteOffset, fBytes.byteLength / 2), expected)

  for (const transposeOrder of [
    [2, 1, 0],
    [1, 0, 2],
    [0, 2, 1],
  ]) {
    const tArray = await zarr.open(
      zarr.root(makeV3TransposeStore({ shape, chunks: shape, transposeOrder, values: valueAt })),
      { kind: 'array' },
    )
    const tView = await zarr.get(tArray, [zarr.slice(0, 4), zarr.slice(0, 5), zarr.slice(0, 6)])
    const tBytes = bytesFromZarrView(tView)
    assert.deepEqual(
      new Uint16Array(tBytes.buffer, tBytes.byteOffset, tBytes.byteLength / 2),
      expected,
      `v3 transpose ${transposeOrder.join(',')} matches C-order voxels`,
    )
  }

  // Sub-box slice of an F-order array must also match exact voxel values.
  const subView = await zarr.get(fArray, [zarr.slice(1, 3), zarr.slice(2, 5), zarr.slice(1, 4)])
  const subBytes = bytesFromZarrView(subView)
  const subActual = new Uint16Array(subBytes.buffer, subBytes.byteOffset, subBytes.byteLength / 2)
  const subExpected = []
  for (let z = 1; z < 3; z++) {
    for (let y = 2; y < 5; y++) {
      for (let x = 1; x < 4; x++) {
        subExpected.push(valueAt(z, y, x))
      }
    }
  }
  assert.deepEqual([...subActual], subExpected)
})

test('resolveOmezarrAxisLayout maps 3D-5D transposed axes and refuses 2D or non-3D spatial layouts', async () => {
  // WEBKNOSSOS-style 4D [c, x, y, z] v3 store with transpose codec.
  const axesCxyz = [
    { name: 'c', type: 'channel' },
    { name: 'x', type: 'space', unit: 'nanometer' },
    { name: 'y', type: 'space', unit: 'nanometer' },
    { name: 'z', type: 'space', unit: 'nanometer' },
  ]
  const layout = resolveOmezarrAxisLayout(axesCxyz, 4)
  assert.deepEqual(spatialDimensions([1, 6, 5, 4], layout), [6, 5, 4])
  assert.equal(layout.channelAxis, 0)
  assert.equal(layout.isNative3dZyx, false)

  const transform = spatialTransformMm(
    [
      [{ type: 'scale', scale: [1, 11.24, 11.24, 28] }],
      [{ type: 'translation', translation: [0, 100, 200, 300] }],
    ],
    layout.unitsMm,
    [layout.xAxis, layout.yAxis, layout.zAxis],
  )
  assert.ok(Math.abs(transform.spacing[0] - 11.24e-6) < 1e-12)
  assert.ok(Math.abs(transform.spacing[1] - 11.24e-6) < 1e-12)
  assert.ok(Math.abs(transform.spacing[2] - 28e-6) < 1e-12)
  assert.ok(Math.abs(transform.translation[0] - 1e-4) < 1e-12)
  assert.ok(Math.abs(transform.translation[2] - 3e-4) < 1e-12)

  // Read voxels from a [c, x, y, z] store and compare with direct (x, y, z) coordinates.
  const cxyzValue = (_c, x, y, z) => (z * 30 + y * 6 + x + 1) & 0xff
  const cxyzArray = await zarr.open(
    zarr.root(
      makeV3TransposeStore({
        shape: [1, 6, 5, 4],
        chunks: [1, 6, 5, 4],
        transposeOrder: [0, 3, 2, 1],
        dtype: 'uint8',
        values: cxyzValue,
      }),
    ),
    { kind: 'array' },
  )
  const selection = buildZarrRegionSelection(layout, [1, 2, 1], [3, 2, 2], 0)
  const view = await zarr.get(cxyzArray, selection)
  const bytes = bytesFromZarrView(view, layout)
  const expected = []
  for (let z = 1; z < 3; z++) {
    for (let y = 2; y < 4; y++) {
      for (let x = 1; x < 4; x++) {
        expected.push(cxyzValue(0, x, y, z))
      }
    }
  }
  assert.deepEqual([...bytes], expected)

  // 5D [t, c, z, y, x] and NGFF 0.3 string axes + NGFF 0.2 omitted axes.
  const layout5d = resolveOmezarrAxisLayout(['t', 'c', 'z', 'y', 'x'], 5)
  assert.deepEqual(spatialDimensions([2, 3, 60, 256, 256], layout5d), [256, 256, 60])
  assert.equal(layout5d.channelAxis, 1)

  const layoutV02 = resolveOmezarrAxisLayout(undefined, 5)
  assert.deepEqual(spatialDimensions([1, 2, 60, 256, 256], layoutV02), [256, 256, 60])
  assert.equal(layoutV02.channelAxis, 1)

  // RFC-5 / 0.4-zarr3 coordinateSystems (WEBKNOSSOS l4_sample/color) and Zarr v3 dimension_names.
  const rf5Axes = axesFromMultiscale(
    {
      coordinateSystems: [
        { name: 'color-cs', axes: axesCxyz },
      ],
    },
    [{ type: 'scale', scale: [1, 11.24, 11.24, 28], output: 'color-cs' }],
  )
  const rf5Layout = resolveOmezarrAxisLayout(rf5Axes, 4)
  assert.deepEqual(spatialDimensions([1, 4096, 4096, 2048], rf5Layout), [4096, 4096, 2048])
  assert.equal(rf5Layout.xAxis, 1)
  assert.equal(rf5Layout.yAxis, 2)
  assert.equal(rf5Layout.zAxis, 3)

  const dimNameAxes = axesFromMultiscale({}, undefined, ['c', 'x', 'y', 'z'])
  assert.deepEqual(
    spatialDimensions([1, 256, 256, 512], resolveOmezarrAxisLayout(dimNameAxes, 4)),
    [256, 256, 512],
  )

  // 2D yx, 3D tyx, and 3D cyx stores must be refused instead of treating t or c as z.
  assert.throws(
    () =>
      resolveOmezarrAxisLayout(
        [
          { name: 'y', type: 'space', unit: 'micrometer' },
          { name: 'x', type: 'space', unit: 'micrometer' },
        ],
        2,
      ),
    /requires a 3D volume with x, y, and z spatial axes/i,
  )
  assert.throws(
    () =>
      resolveOmezarrAxisLayout(
        [
          { name: 't', type: 'time', unit: 'second' },
          { name: 'y', type: 'space', unit: 'micrometer' },
          { name: 'x', type: 'space', unit: 'micrometer' },
        ],
        3,
      ),
    /axes \(t, y, x\).*x, y, and z spatial axes/i,
  )
  assert.throws(
    () =>
      resolveOmezarrAxisLayout(
        [
          { name: 'c', type: 'channel' },
          { name: 'y', type: 'space', unit: 'micrometer' },
          { name: 'x', type: 'space', unit: 'micrometer' },
        ],
        3,
      ),
    /axes \(c, y, x\).*x, y, and z spatial axes/i,
  )
  assert.throws(() => resolveOmezarrAxisLayout(undefined, 2), /2 dimension\(s\)/i)
})

test('resolvePyramidLevelSpacings derives shape-ratio spacing for NGFF 0.1-0.3 without altering explicit 0.4/0.5 scales', () => {
  // NGFF 0.2 XY-downsampled pyramid with no coordinateTransformations.
  const v02Spacings = resolvePyramidLevelSpacings([
    { shape: [256, 256, 60], spacing: [1, 1, 1], hasDatasetScale: false },
    { shape: [128, 128, 60], spacing: [1, 1, 1], hasDatasetScale: false },
    { shape: [64, 64, 60], spacing: [1, 1, 1], hasDatasetScale: false },
  ])
  assert.deepEqual(v02Spacings, [
    [1, 1, 1],
    [2, 2, 1],
    [4, 4, 1],
  ])

  // NGFF 0.4/0.5 stores with explicit dataset scales keep their exact transforms.
  assert.equal(hasScaleTransform([{ type: 'scale', scale: [0.29, 0.26, 0.26] }]), true)
  assert.equal(hasScaleTransform([{ type: 'translation', translation: [1, 2, 3] }]), false)
  const v04Spacings = resolvePyramidLevelSpacings([
    { shape: [256, 256, 60], spacing: [0.00026, 0.00026, 0.00029], hasDatasetScale: true },
    { shape: [128, 128, 60], spacing: [0.00052, 0.00052, 0.00029], hasDatasetScale: true },
    { shape: [64, 64, 60], spacing: [0.00104, 0.00104, 0.00029], hasDatasetScale: true },
  ])
  assert.deepEqual(v04Spacings, [
    [0.00026, 0.00026, 0.00029],
    [0.00052, 0.00052, 0.00029],
    [0.00104, 0.00104, 0.00029],
  ])
})

test('formatOmezarrLoadError explains CORS and missing-store failures with the store URL', () => {
  const cors = formatOmezarrLoadError(
    new TypeError('Failed to fetch'),
    'https://example.org/private.zarr',
  )
  assert.match(cors, /https:\/\/example\.org\/private\.zarr/)
  assert.match(cors, /CORS/i)

  const missing = formatOmezarrLoadError(
    new Error('Not found: v3 array or group'),
    'http://127.0.0.1:8097/does-not-exist.zarr',
  )
  assert.match(missing, /http:\/\/127\.0\.0\.1:8097\/does-not-exist\.zarr/)
  assert.match(missing, /No OME-Zarr store found/i)

  const abort = new DOMException('Aborted', 'AbortError')
  assert.equal(formatOmezarrLoadError(abort, 'https://example.org/a.zarr'), 'Aborted')
})
