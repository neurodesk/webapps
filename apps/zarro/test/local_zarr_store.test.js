import assert from 'node:assert/strict'
import test from 'node:test'
import { FileListTree } from '@neurodesk/webapp-components/local-mounts'
import {
  DirectoryHandleZarrStore,
  FileListZarrStore,
  discoverFileListOmezarrGroups,
  discoverLocalOmezarrGroups,
  isLocalStoreUrl,
} from '../src/local_zarr_store.ts'

function memoryFile(name, data) {
  const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data))
  return {
    kind: 'file',
    name,
    async getFile() {
      return new File([bytes], name)
    },
  }
}

function memoryDir(name, entries, { onGetDir } = {}) {
  const map = new Map()
  for (const [key, value] of Object.entries(entries)) {
    if (value && typeof value === 'object' && value.kind) map.set(key, value)
    else if (value && typeof value === 'object' && !(value instanceof Uint8Array)) map.set(key, memoryDir(key, value, { onGetDir }))
    else map.set(key, memoryFile(key, value))
  }
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const entry of map.values()) yield entry
    },
    async getDirectoryHandle(child) {
      onGetDir?.(`${name}/${child}`)
      const item = map.get(child)
      if (!item) throw new DOMException('Not found', 'NotFoundError')
      if (item.kind !== 'directory') throw new DOMException('Not dir', 'TypeMismatchError')
      return item
    },
    async getFileHandle(child) {
      const item = map.get(child)
      if (!item) throw new DOMException('Not found', 'NotFoundError')
      if (item.kind !== 'file') throw new DOMException('Not file', 'TypeMismatchError')
      return item
    },
  }
}

test('DirectoryHandleZarrStore reads full keys, offset/suffix byte ranges, caches subdir handles, and distinguishes missing keys from errors', async () => {
  const dirLookups = []
  const root = memoryDir('sample.ome.zarr', {
    'zarr.json': JSON.stringify({ attributes: { ome: { multiscales: [{ datasets: [{ path: '0' }] }] } } }),
    '0': {
      c: {
        '0': new Uint8Array([10, 20, 30, 40, 50, 60]),
      },
    },
  }, { onGetDir: (path) => dirLookups.push(path) })

  const store = new DirectoryHandleZarrStore(root)
  assert.equal(isLocalStoreUrl('local://1'), true)
  assert.equal(isLocalStoreUrl('https://example.org/a.zarr'), false)

  const chunk = await store.get('/0/c/0')
  assert.deepEqual([...chunk], [10, 20, 30, 40, 50, 60])

  const slice = await store.getRange('/0/c/0', { offset: 1, length: 3 })
  assert.deepEqual([...slice], [20, 30, 40])

  const suffix = await store.getRange('/0/c/0', { suffixLength: 2 })
  assert.deepEqual([...suffix], [50, 60])

  // Subdirectory handle lookups for '0' and 'c' should be cached across repeated reads.
  assert.deepEqual(dirLookups, ['sample.ome.zarr/0', '0/c'])

  // Missing key returns undefined, never throws.
  assert.equal(await store.get('/0/c/missing'), undefined)

  // Invalid traversal key rejects.
  await assert.rejects(() => store.get('/../secret'), /Invalid Zarr key/)

  // Aborted signal rejects immediately.
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(() => store.get('/0/c/0', { signal: ac.signal }))
})

test('discoverLocalOmezarrGroups finds root and nested OME-Zarr stores without descending into detected stores', async () => {
  const container = memoryDir('dataset', {
    'brain.ome.zarr': {
      '.zattrs': JSON.stringify({ multiscales: [{ datasets: [{ path: '0' }] }] }),
      '0': { '.zattrs': JSON.stringify({ multiscales: [{ datasets: [{ path: '0' }] }] }) },
    },
    nested: {
      'histology.ome.zarr': {
        'zarr.json': JSON.stringify({ attributes: { multiscales: [{ datasets: [{ path: '0' }] }] } }),
      },
    },
  })

  const groups = await discoverLocalOmezarrGroups(container)
  assert.deepEqual(groups.map((g) => g.path), ['brain.ome.zarr', 'nested/histology.ome.zarr'])
})

test('FileListZarrStore and discoverFileListOmezarrGroups support Firefox/Safari folder snapshots', async () => {
  const make = (rel, body) => {
    const f = new File([body], rel.split('/').at(-1))
    Object.defineProperty(f, 'webkitRelativePath', { value: rel })
    return f
  }
  const tree = new FileListTree([
    make('exports/sample.ome.zarr/zarr.json', JSON.stringify({ attributes: { ome: { multiscales: [{ datasets: [{ path: '0' }] }] } } })),
    make('exports/sample.ome.zarr/0/0', new Uint8Array([1, 2, 3, 4])),
  ])
  const groups = await discoverFileListOmezarrGroups(tree)
  assert.deepEqual(groups.map((g) => g.path), ['sample.ome.zarr'])

  const store = new FileListZarrStore(tree, groups[0].path)
  assert.deepEqual([...(await store.get('/0/0'))], [1, 2, 3, 4])
  assert.deepEqual([...(await store.getRange('/0/0', { offset: 2, length: 2 }))], [3, 4])
  assert.equal(await store.get('/0/missing'), undefined)
})
