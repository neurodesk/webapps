import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  detectOmezarrColorModel,
  labelIdsToRgba,
  parseImageLabelLut,
  rgbPlanesToLuminance,
  rgbPlanesToRgb24,
  rgbPlanesToRgba,
} from '../src/rgb_omezarr.ts'
import { VolumeRgbPlaneSource } from '../src/volume_plane_source.ts'
import { createNiftiHeader } from '../src/nifti_export.ts'
import {
  addStainLayer,
  parseStainLayers,
  serializeStainLayers,
} from '../src/stain_layers.ts'
import {
  allNextbrainStoreUrls,
  nextbrainGroupForSubject,
  nextbrainGroups,
  nextbrainStoreUrl,
  nextbrainSubjectForStoreUrl,
  nextbrainSubjects,
  nextbrainSubjectsInGroup,
  nextbrainViewerLayers,
} from '../src/nextbrain_catalog.ts'

const rgbOmeAttrs = {
  ome: {
    version: '0.5',
    multiscales: [
      {
        axes: [
          { name: 'c', type: 'channel' },
          { name: 'z', type: 'space', unit: 'millimeter' },
          { name: 'y', type: 'space', unit: 'millimeter' },
          { name: 'x', type: 'space', unit: 'millimeter' },
        ],
      },
    ],
    omero: {
      channels: [
        { label: 'R', color: 'FF0000' },
        { label: 'G', color: '00FF00' },
        { label: 'B', color: '0000FF' },
      ],
      rdefs: { model: 'color' },
    },
  },
}

const rgb5dOmeAttrs = {
  ome: {
    version: '0.5',
    multiscales: [
      {
        axes: [
          { name: 't', type: 'time' },
          { name: 'c', type: 'channel' },
          { name: 'z', type: 'space', unit: 'millimeter' },
          { name: 'y', type: 'space', unit: 'millimeter' },
          { name: 'x', type: 'space', unit: 'millimeter' },
        ],
      },
    ],
    omero: {
      channels: [
        { label: 'Red', color: '#ff0000' },
        { label: 'Green', color: '#00ff00' },
        { label: 'Blue', color: '#0000ff' },
      ],
      rdefs: { model: 'color' },
    },
  },
}

const labelOmeAttrs = {
  ome: {
    version: '0.5',
    multiscales: [
      {
        axes: [
          { name: 'z', type: 'space', unit: 'millimeter' },
          { name: 'y', type: 'space', unit: 'millimeter' },
          { name: 'x', type: 'space', unit: 'millimeter' },
        ],
      },
    ],
    'image-label': {
      version: '0.5',
      colors: [
        { 'label-value': 0, rgba: [0, 0, 0, 0] },
        { 'label-value': 7, rgba: [220, 248, 164, 255] },
        { 'label-value': 2035, rgba: [255, 192, 32, 255] },
      ],
    },
  },
}

test('detectOmezarrColorModel enforces strict RGB and label detection across all levels', () => {
  // 4D [3,z,y,x] RGB across pyramid levels
  assert.equal(
    detectOmezarrColorModel(rgbOmeAttrs, [[3, 16, 20, 24], [3, 8, 10, 12]], 'uint8'),
    'rgb',
  )
  // 5D [1,3,z,y,x] bioformats2raw RGB
  assert.equal(
    detectOmezarrColorModel(rgb5dOmeAttrs, [[1, 3, 16, 20, 24], [1, 3, 8, 10, 12]], 'uint8'),
    'rgb',
  )
  // Mismatched pyramid level shape stays grayscale
  assert.equal(
    detectOmezarrColorModel(rgbOmeAttrs, [[3, 16, 20, 24], [1, 8, 10, 12]], 'uint8'),
    'gray',
  )
  // uint16 stays grayscale
  assert.equal(detectOmezarrColorModel(rgbOmeAttrs, [[3, 16, 20, 24]], 'uint16'), 'gray')
  // 4-channel microscopy stays grayscale
  assert.equal(detectOmezarrColorModel(rgbOmeAttrs, [[4, 16, 20, 24]], 'uint8'), 'gray')
  // 3-channel fluorescence with RGB display colours (mCherry/GFP/DAPI) stays grayscale
  assert.equal(
    detectOmezarrColorModel(
      {
        ome: {
          multiscales: rgbOmeAttrs.ome.multiscales,
          omero: {
            channels: [
              { label: 'mCherry', color: 'FF0000' },
              { label: 'GFP', color: '00FF00' },
              { label: 'DAPI', color: '0000FF' },
            ],
            rdefs: { model: 'color' },
          },
        },
      },
      [[3, 16, 20, 24]],
      'uint8',
    ),
    'gray',
  )
  // Missing rdefs.model='color' stays grayscale
  assert.equal(
    detectOmezarrColorModel(
      {
        ome: {
          multiscales: rgbOmeAttrs.ome.multiscales,
          omero: {
            channels: [
              { label: 'R', color: 'FF0000' },
              { label: 'G', color: '00FF00' },
              { label: 'B', color: '0000FF' },
            ],
            rdefs: { model: 'greyscale' },
          },
        },
      },
      [[3, 16, 20, 24]],
      'uint8',
    ),
    'gray',
  )
  // Malformed numeric color/label values do not throw and stay grayscale
  assert.equal(
    detectOmezarrColorModel(
      {
        ome: {
          multiscales: rgbOmeAttrs.ome.multiscales,
          omero: {
            channels: [
              { label: 1, color: 0xff0000 },
              { label: 'G', color: '00FF00' },
              { label: 'B', color: '0000FF' },
            ],
            rdefs: { model: 'color' },
          },
        },
      },
      [[3, 16, 20, 24]],
      'uint8',
    ),
    'gray',
  )
  // Missing omero metadata stays grayscale
  assert.equal(
    detectOmezarrColorModel({ ome: { multiscales: rgbOmeAttrs.ome.multiscales } }, [[3, 16, 20, 24]], 'uint8'),
    'gray',
  )
  // NGFF image-label uint16 volume is detected as 'label'
  assert.equal(
    detectOmezarrColorModel(labelOmeAttrs, [[16, 20, 24], [8, 10, 12]], 'uint16'),
    'label',
  )
})

test('detectOmezarrColorModel accepts channel/ch and time axis aliases and resolved channel layouts', () => {
  const omero = rgbOmeAttrs.ome.omero
  for (const chName of ['channel', 'ch']) {
    const attrs4d = {
      multiscales: [{ axes: [{ name: chName }, { name: 'z' }, { name: 'y' }, { name: 'x' }] }],
      omero,
    }
    assert.equal(detectOmezarrColorModel(attrs4d, [[3, 4, 5, 6]], 'uint8'), 'rgb')

    const attrs5d = {
      multiscales: [
        { axes: [{ name: 'time' }, { name: chName }, { name: 'z' }, { name: 'y' }, { name: 'x' }] },
      ],
      omero,
    }
    assert.equal(detectOmezarrColorModel(attrs5d, [[1, 3, 4, 5, 6]], 'uint8'), 'rgb')
  }

  // Trailing channel axis resolved from axis metadata still passes RGB checks.
  const trailingAttrs = {
    multiscales: [{ axes: [{ name: 'z' }, { name: 'y' }, { name: 'x' }, { name: 'channel' }] }],
    omero,
  }
  assert.equal(
    detectOmezarrColorModel(
      trailingAttrs,
      [[4, 5, 6, 3]],
      'uint8',
      [{ zAxis: 0, yAxis: 1, xAxis: 2, channelAxis: 3 }],
    ),
    'rgb',
  )
})

test('parseImageLabelLut and labelIdsToRgba render LUT colours and opaque background', () => {
  const lut = parseImageLabelLut(labelOmeAttrs)
  assert.ok(lut)
  assert.equal(lut.maxId, 2035)
  const rgba = labelIdsToRgba(new Uint16Array([0, 7, 2035, 999]), lut)
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 255])
  assert.deepEqual([...rgba.slice(4, 8)], [220, 248, 164, 255])
  assert.deepEqual([...rgba.slice(8, 12)], [255, 192, 32, 255])
  // Unmapped non-zero ID gets a visible non-black deterministic fallback
  assert.equal(rgba[15], 255)
  assert.ok(rgba[12] + rgba[13] + rgba[14] > 0)
})

test('RGB plane packers preserve distinct channel order and alpha', () => {
  const r = new Uint8Array([200, 10])
  const g = new Uint8Array([100, 20])
  const b = new Uint8Array([50, 240])
  assert.deepEqual([...rgbPlanesToRgba(r, g, b)], [200, 100, 50, 255, 10, 20, 240, 255])
  assert.deepEqual([...rgbPlanesToRgb24(r, g, b)], [200, 100, 50, 10, 20, 240])
  assert.deepEqual(
    [...rgbPlanesToLuminance(r, g, b)],
    [(77 * 200 + 150 * 100 + 29 * 50) >> 8, (77 * 10 + 150 * 20 + 29 * 240) >> 8],
  )
})

test('VolumeRgbPlaneSource omits fetchTileSamples and returns raw-rgba tile bytes', async () => {
  const rgbaBytes = new Uint8Array(4 * 3 * 4)
  for (let i = 0; i < 12; i++) {
    rgbaBytes[i * 4] = 210
    rgbaBytes[i * 4 + 1] = 120
    rgbaBytes[i * 4 + 2] = 180
    rgbaBytes[i * 4 + 3] = 255
  }
  const source = new VolumeRgbPlaneSource(
    {
      datatypeCode: 2,
      levels: [{ level: 0, shape: [4, 3, 2], spacing: [0.2, 0.2, 0.2] }],
      fetchChunk: async () => new Uint8Array(12),
      fetchRgbaChunk: async () => rgbaBytes,
    },
    {
      id: 'nextbrain-rgb',
      name: 'H&E',
      plane: 'axial',
      index: 1,
      window: [0, 255],
    },
  )
  assert.equal('fetchTileSamples' in source, false)
  assert.equal(source.manifest.channels, 'rgb')
  assert.equal(source.manifest.channelInfo, undefined)
  assert.equal(source.manifest.levels[0]?.codec, 'raw-rgba')
  const level = source.manifest.levels[0]
  const tile = level.tiles[0]
  const bytes = await source.fetchTileBytes(level, tile, 'L0/0/0')
  assert.equal(bytes.byteLength, 4 * 3 * 4)
  assert.deepEqual([...bytes.slice(0, 4)], [210, 120, 180, 255])
})

test('createNiftiHeader writes DT_RGB24 and optional intensity slope/intercept', () => {
  const rgbHeader = createNiftiHeader({
    shape: [8, 6, 4],
    spacing: [0.2, 0.2, 0.2],
    affineOrigin: [-41.5, -86.7, -80.0],
    datatypeCode: 128,
    numBitsPerVoxel: 24,
    calMin: 0,
    calMax: 255,
  })
  const view = new DataView(rgbHeader.buffer)
  assert.equal(view.getInt16(70, true), 128)
  assert.equal(view.getInt16(72, true), 24)
  assert.equal(view.getFloat32(112, true), 1)
  assert.equal(view.getFloat32(116, true), 0)

  const slope = 0.0035
  const inter = 1.25
  const mriHeader = createNiftiHeader({
    shape: [8, 6, 4],
    spacing: [0.4, 0.4, 0.4],
    affineOrigin: [-41.4, -86.6, -79.9],
    datatypeCode: 512,
    numBitsPerVoxel: 16,
    calMin: 2000 * slope + inter,
    calMax: 40000 * slope + inter,
    sclSlope: slope,
    sclInter: inter,
  })
  const mriView = new DataView(mriHeader.buffer)
  assert.ok(Math.abs(mriView.getFloat32(112, true) - slope) < 1e-6)
  assert.ok(Math.abs(mriView.getFloat32(116, true) - inter) < 1e-6)
  assert.ok(Math.abs(mriView.getFloat32(124, true) - (40000 * slope + inter)) < 1e-3)
  assert.ok(Math.abs(mriView.getFloat32(128, true) - (2000 * slope + inter)) < 1e-3)
})

test('stain layer serialization round-trips nextbrain layers', () => {
  const { layers } = addStainLayer([], {
    name: 'Case 1 — H&E histology',
    source: 'nextbrain',
    storeUrls: ['https://huggingface.co/datasets/neurodeskorg/nextbrain-omezarr/resolve/0123456789abcdef0123456789abcdef01234567/sub-01/sub-01_stain-HE.ome.zarr/'],
  })
  const parsed = parseStainLayers(serializeStainLayers(layers))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.source, 'nextbrain')
})

test('VolumeRgbPlaneSource computes anisotropic downsample on 2D-in-plane pyramids for sagittal/coronal panes', () => {
  const source = new VolumeRgbPlaneSource(
    {
      datatypeCode: 2,
      levels: [
        { level: 0, shape: [2048, 2048, 36], spacing: [0.0079375, 0.0079375, 0.25] },
        { level: 1, shape: [1024, 1024, 36], spacing: [0.015875, 0.015875, 0.25] },
        { level: 2, shape: [512, 512, 36], spacing: [0.03175, 0.03175, 0.25] },
        { level: 3, shape: [256, 256, 36], spacing: [0.0635, 0.0635, 0.25] },
      ],
      fetchChunk: async () => new Uint8Array(0),
      fetchRgbaChunk: async () => new Uint8Array(0),
    },
    {
      id: 'nextbrain-hr-sagittal',
      name: 'Block 33',
      plane: 'sagittal',
      index: 1024,
      window: [0, 255],
    },
  )
  assert.deepEqual(
    source.manifest.levels.map((level) => level.downsample),
    [1, 2, 4, 8],
  )
})

test('nextbrain catalog builds pinned URLs, grouped specimens, and matches index.html options', () => {
  const groups = nextbrainGroups()
  assert.deepEqual(groups.map((g) => g.id), ['featured', 'sub-01', 'sub-02', 'sub-03', 'sub-04', 'sub-05'])

  const featured = nextbrainSubjectsInGroup('featured')
  assert.equal(featured.length, 7)
  assert.equal(featured[0]?.id, 'sub-01-block-33')
  assert.equal(featured[1]?.id, 'atlas-3d')

  const subjects = nextbrainSubjects()
  assert.equal(subjects.length, 438)
  assert.equal(allNextbrainStoreUrls().length, 1099)

  const blockLayers = nextbrainViewerLayers('sub-01-block-33')
  assert.deepEqual(blockLayers.map((layer) => layer.id), ['aparc', 'PD', 'LFB', 'HE'])
  assert.match(blockLayers[0].storeUrl, /sub-01-block-33_stain-HE\.ome\.zarr\/labels\/aparc\/$/)
  assert.equal(nextbrainSubjectForStoreUrl(blockLayers[3].storeUrl), 'sub-01-block-33')

  const atlasLayers = nextbrainViewerLayers('atlas-3d')
  assert.deepEqual(atlasLayers.map((layer) => layer.id), ['aparc', 'probRGB'])
  assert.equal(nextbrainSubjectForStoreUrl(atlasLayers[1].storeUrl), 'atlas-3d')
  assert.equal(nextbrainGroupForSubject('atlas-3d'), 'featured')

  const t2Layers = nextbrainViewerLayers('sub-01-t2w')
  assert.deepEqual(t2Layers.map((layer) => layer.id), ['T2w'])
  assert.equal(nextbrainGroupForSubject('sub-01-t2w'), 'sub-01')

  const bfLayers = nextbrainViewerLayers('sub-05-blockface-B5.1')
  assert.deepEqual(bfLayers.map((layer) => layer.id), ['BF'])
  assert.equal(nextbrainGroupForSubject('sub-05-blockface-B5.1'), 'sub-05')

  const hrBlockLayers = nextbrainViewerLayers('sub-04-block-32')
  assert.deepEqual(hrBlockLayers.map((layer) => layer.id), ['aparc', 'PD', 'LFB', 'HE'])
  assert.equal(nextbrainGroupForSubject('sub-04-block-32'), 'sub-04')

  const layers = nextbrainViewerLayers('sub-01')
  assert.deepEqual(layers.map((layer) => layer.id), ['aparc', 'PD', 'LFB', 'HE'])
  assert.match(layers[0].storeUrl, /sub-01_stain-HE\.ome\.zarr\/labels\/aparc\/$/)
  assert.equal(nextbrainSubjectForStoreUrl(layers[0].storeUrl), 'sub-01')
  assert.equal(nextbrainSubjectForStoreUrl(layers[3].storeUrl), 'sub-01')
  assert.throws(() => nextbrainStoreUrl('neurodeskorg/nextbrain-omezarr', 'main', 'sub-01/a.zarr'))

  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const colMatch = html.match(/<select[^>]*id="nextbrainCollection"[^>]*>([\s\S]*?)<\/select>/)
  assert.ok(colMatch, 'index.html should define #nextbrainCollection select')
  const colValues = [...colMatch[1].matchAll(/value="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(colValues, groups.map((g) => g.id))

  const selectMatch = html.match(/<select[^>]*id="nextbrainSubject"[^>]*>([\s\S]*?)<\/select>/)
  assert.ok(selectMatch, 'index.html should define #nextbrainSubject select')
  const optionValues = [...selectMatch[1].matchAll(/value="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(optionValues, featured.map((subject) => subject.id))
})
