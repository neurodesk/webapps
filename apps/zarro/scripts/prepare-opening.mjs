// Prepare an asset for a public scalar DANDI stain. Only the resulting JSON
// manifest belongs in git. The compressed planes go on the asset release.
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import * as zarr from 'zarrita'
import { dandiZarrStoreUrl } from '../src/dandi_archive.ts'
import { layoutTranslatedBlocks, spatialTransformMm } from '../src/mosaic_layout.ts'
import { compositeMosaicBlocks, mosaicSamplingWindow } from '../src/mosaic_composite.ts'
import { PLANE_DEFINITIONS, planeSliceIndex } from '../src/volume_plane_source.ts'
import { withOptionalConsolidatedMetadata } from '../src/zarr_store.ts'

const [output, tag, dandiset, glob, ...levels] = process.argv.slice(2)
if (!levels.length || !/^\d{6}$/.test(dandiset) || !/^zarro-[\w-]+$/.test(tag)) {
  throw new Error('Usage: node prepare-opening.mjs OUTPUT RELEASE_TAG DANDISET GLOB LEVEL...')
}

async function listStores() {
  const query = new URLSearchParams({ glob, metadata: 'true', page_size: '20' })
  const response = await fetch(`https://api.dandiarchive.org/api/dandisets/${dandiset}/versions/draft/assets/?${query}`)
  if (!response.ok) throw new Error(`DANDI returned ${response.status}`)
  const { results, next } = await response.json()
  if (next || results.length < 2) throw new Error('Expected one small translated stain group')
  return results.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }))
    .map(({ zarr, metadata }) => {
      const checksum = metadata.digest['dandi:dandi-zarr-checksum']
      if (!checksum || !zarr) throw new Error('Expected checksummed Zarr assets')
      return { id: zarr, checksum }
    })
}

const stores = await listStores()
const inputs = await Promise.all(stores.map(async ({ id }) => {
  const url = dandiZarrStoreUrl(id)
  const store = new zarr.FetchStore(url, {
    fetch: async (request) => {
      const response = await fetch(request)
      if (!response.ok) throw new Error(`${request.url} returned ${response.status}`)
      return response
    },
  })
  const root = zarr.root(await withOptionalConsolidatedMetadata(store))
  const group = await zarr.open(root, { kind: 'group' })
  const scale = group.attrs.multiscales[0]
  if (scale.axes.map(axis => axis.name).join() !== 't,c,z,y,x' ||
      scale.axes.slice(-3).some(axis => axis.unit !== 'micrometer')) {
    throw new Error('Expected TCZYX in micrometres')
  }
  return { id, root, scale }
}))

async function geometry(index) {
  const arrays = []
  const blocks = []
  for (const { id, root, scale } of inputs) {
    const dataset = scale.datasets[index]
    const array = await zarr.open(root.resolve(`/${dataset.path}`), { kind: 'array' })
    if (array.dtype !== 'uint16' || array.shape[0] !== 1 || array.shape[1] !== 1) {
      throw new Error('Expected a scalar uint16 stain')
    }
    arrays.push(array)
    blocks.push({
      id,
      shape: array.shape.slice(-3).reverse(),
      ...spatialTransformMm(
        [dataset.coordinateTransformations, scale.coordinateTransformations],
        [1, 1, 0.001, 0.001, 0.001],
      ),
    })
  }
  return { ...layoutTranslatedBlocks(blocks), arrays }
}

const base = await geometry(0)
const bundles = []
await mkdir(output, { recursive: true })
for (const level of levels.map(Number)) {
  const { shape, blocks, arrays } = await geometry(level)
  const planes = Object.values(PLANE_DEFINITIONS).map(({ plane, normalAxis }) => {
    const count = base.shape[normalAxis]
    const index = planeSliceIndex(Math.floor(count / 2), count, shape[normalAxis])
    const origin = [0, 0, 0]
    const dims = [...shape]
    origin[normalAxis] = index
    dims[normalAxis] = 1
    return { plane, index, origin, dims, samples: [] }
  })
  // Read each coarse strip once. Use the viewer's own cropped interpolation
  // and blending code, in the same order as for a native tile.
  for (const [i, { voxelOrigin, shape: size }] of blocks.entries()) {
    if (size.reduce((a, b) => a * b) > 64 * 1024 * 1024) throw new Error('Strip too large')
    const { data } = await zarr.get(arrays[i], [0, 0, null, null, null])
    for (const { origin, dims, samples } of planes) {
      const window = mosaicSamplingWindow(voxelOrigin, size, origin, dims)
      if (!window) continue
      const [x, y, z] = window.sourceOrigin
      const [w, h, d] = window.sourceDims
      const cropped = new Uint16Array(w * h * d)
      for (let k = 0; k < d; k++) {
        for (let j = 0; j < h; j++) {
          const start = ((z + k) * size[1] + y + j) * size[0] + x
          cropped.set(data.subarray(start, start + w), (k * h + j) * w)
        }
      }
      samples.push({ voxelOrigin, shape: size, ...window, bytes: new Uint8Array(cropped.buffer) })
    }
  }
  const slices = []
  const pixels = []
  for (const { plane, index, origin, dims, samples } of planes) {
    const bytes = compositeMosaicBlocks(origin, dims, 2, samples)
    slices.push({ plane, index, bytes: bytes.byteLength })
    pixels.push(bytes)
  }
  const packed = gzipSync(Buffer.concat(pixels), { level: 9 })
  const sha256 = createHash('sha256').update(packed).digest('hex')
  await writeFile(join(output, `${sha256}.bin`), packed)
  bundles.push({ level, shape, slices, sha256, bytes: packed.length })
  console.log(`L${level} ${shape.join(' × ')}: ${packed.length} bytes, ${sha256}`)
}
if (JSON.stringify(stores) !== JSON.stringify(await listStores())) {
  throw new Error('DANDI changed while reading')
}
await writeFile(join(output, 'opening.json'),
  JSON.stringify({ tag, dandiset, glob, stores, bundles }, null, 2) + '\n')
