import assert from 'node:assert/strict'
import test from 'node:test'
import * as zarr from 'zarrita'
import { withOptionalConsolidatedMetadata } from '../src/zarr_store.ts'
import {
  classifyRemoteUrl,
  isPrecomputedUrl,
  isSlideFileName,
  stripPrecomputedPrefix,
  wrapMultiscaleStore,
} from '../src/multiformat_source.ts'

test('classifyRemoteUrl distinguishes EM files, Neuroglancer Precomputed, multi-format slides, and OME-Zarr', () => {
  assert.equal(
    classifyRemoteUrl('https://files.wwpdb.org/pub/emdb/structures/EMD-2225/map/emd_2225.map.gz'),
    'em-file',
  )
  assert.equal(
    classifyRemoteUrl('precomputed://https://data.niivue.com/precomputed/bigbrain-2015-8bit'),
    'precomputed',
  )
  assert.equal(
    classifyRemoteUrl('https://example.org/slides/Aperio-1.svs'),
    'slide',
  )
  assert.equal(
    classifyRemoteUrl('https://iiif.wellcomecollection.org/presentation/v3/b33546368'),
    'slide',
  )
  assert.equal(
    classifyRemoteUrl('https://idc.example.org/dicomweb/studies/1.2.3/series/4.5.6'),
    'slide',
  )
  assert.equal(
    classifyRemoteUrl('https://data.niivue.com/streaming/dicom-wsi/3dhistech-1.json'),
    'slide',
  )
  assert.equal(
    classifyRemoteUrl('https://example.org/astronomy/ngc1300.fits'),
    'slide',
  )
  assert.equal(
    classifyRemoteUrl('https://dandiarchive.s3.amazonaws.com/zarr/abc123/'),
    'zarr-like',
  )
  assert.equal(isPrecomputedUrl('precomputed://https://example.org/em'), true)
  assert.equal(
    stripPrecomputedPrefix('precomputed://https://example.org/em'),
    'https://example.org/em',
  )
  assert.equal(isSlideFileName('slide.svs'), true)
  assert.equal(isSlideFileName('frame_001.dcm'), true)
  assert.equal(isSlideFileName('nebula.fits'), true)
})

test('confirmed v3 groups open without v2 round trips and a placeholder response preserves v2 discovery', async () => {
  const bytes = text => new TextEncoder().encode(text)
  for (const v3 of [true, false]) {
    const keys = []
    const store = zarr.withByteCaching({
      async get(path) {
        keys.push(path)
        if (path === '/zarr.json') return bytes(v3
          ? '{"zarr_format":3,"node_type":"group","attributes":{"title":"v3"}}'
          : '<html>Not found</html>')
        if (path === '/.zgroup') return bytes('{"zarr_format":2}')
        if (path === '/.zattrs') return bytes('{"title":"v2"}')
      },
    })
    const wrapped = await wrapMultiscaleStore(store)
    const root = zarr.root(await withOptionalConsolidatedMetadata(store, undefined, wrapped.v3Group))
    const group = await (wrapped.v3Group ? zarr.open.v3 : zarr.open)(root, { kind: 'group' })
    assert.equal(group.attrs.title, v3 ? 'v3' : 'v2')
    if (v3) assert.deepEqual(keys, ['/zarr.json'])
    else assert.ok(keys.includes('/.zmetadata'))
  }
})

test('wrapMultiscaleStore leaves OME-Zarr stores untouched with zero extra probes and adapts N5 and Precomputed stores', async () => {
  const encoder = new TextEncoder()

  // OME-Zarr v3 stops immediately at /zarr.json without probing N5/Precomputed.
  const zarrKeys = []
  const zarrV3 = {
    async get(key) {
      zarrKeys.push(key)
      if (key === '/zarr.json') return encoder.encode('{"zarr_format":3}')
      return undefined
    },
  }
  const wrappedZarr = await wrapMultiscaleStore(zarrV3)
  assert.equal(wrappedZarr.format, 'ome-zarr')
  assert.equal(wrappedZarr.store, zarrV3)
  assert.deepEqual(zarrKeys, ['/zarr.json'])

  // N5 store wraps with n5Store and answers Zarr v2 .zattrs.
  const n5Root = {
    async get(key) {
      if (key === '/attributes.json') {
        return encoder.encode(
          JSON.stringify({
            n5: '2.5.0',
            scales: [[1, 1, 1]],
            resolution: [10, 10, 10],
            units: ['um', 'um', 'um'],
          }),
        )
      }
      if (key === '/s0/attributes.json') {
        return encoder.encode(
          JSON.stringify({
            dimensions: [16, 16, 16],
            blockSize: [16, 16, 16],
            dataType: 'uint8',
            compression: { type: 'raw' },
          }),
        )
      }
      return undefined
    },
  }
  const wrappedN5 = await wrapMultiscaleStore(n5Root)
  assert.equal(wrappedN5.format, 'n5')
  const n5AttrsBytes = await wrappedN5.store.get('/.zattrs')
  assert.ok(n5AttrsBytes)
  const n5Attrs = JSON.parse(new TextDecoder().decode(n5AttrsBytes))
  assert.ok(Array.isArray(n5Attrs.multiscales))

  // Neuroglancer Precomputed store wraps with precomputedStore and answers .zattrs.
  const precomputedRoot = {
    async get(key) {
      if (key === '/info') {
        return encoder.encode(
          JSON.stringify({
            type: 'image',
            data_type: 'uint8',
            num_channels: 1,
            scales: [
              {
                key: '8nm',
                size: [64, 64, 32],
                resolution: [8, 8, 40],
                chunk_sizes: [[32, 32, 16]],
                encoding: 'raw',
              },
            ],
          }),
        )
      }
      return undefined
    },
  }
  const wrappedPre = await wrapMultiscaleStore(precomputedRoot)
  assert.equal(wrappedPre.format, 'precomputed')
  const preAttrsBytes = await wrappedPre.store.get('/.zattrs')
  assert.ok(preAttrsBytes)
  const preAttrs = JSON.parse(new TextDecoder().decode(preAttrsBytes))
  assert.equal(preAttrs.multiscales[0].datasets[0].path, 's0')
})
