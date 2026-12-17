import type { AbsolutePath, AsyncReadable, RangeQuery } from 'zarrita'
import type { FileListTree } from '@neurodesk/webapp-components/local-mounts'

export const LOCAL_STORE_PREFIX = 'local://'

export function isLocalStoreUrl(value: string): boolean {
  return value.startsWith(LOCAL_STORE_PREFIX)
}

function splitZarrKey(key: AbsolutePath): string[] {
  const clean = String(key || '').replace(/^\/+/, '')
  if (!clean) return []
  const segments = clean.split('/').filter(Boolean)
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('\0') || seg.includes('\\')) {
      throw new Error(`Invalid Zarr key segment: ${seg}`)
    }
  }
  return segments
}

function isMissingEntryError(error: unknown): boolean {
  const name = error instanceof Error || (typeof error === 'object' && error !== null && 'name' in error)
    ? String((error as { name?: unknown }).name)
    : ''
  return name === 'NotFoundError' || name === 'TypeMismatchError'
}

async function readRangeFromBlob(blob: Blob, range: RangeQuery, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted()
  let start = 0
  let end = blob.size
  if ('suffixLength' in range) {
    const len = Math.max(0, Math.min(range.suffixLength, blob.size))
    start = blob.size - len
    end = blob.size
  } else {
    start = Math.max(0, Math.min(range.offset, blob.size))
    end = Math.max(start, Math.min(start + range.length, blob.size))
  }
  const buffer = await blob.slice(start, end).arrayBuffer()
  signal?.throwIfAborted()
  return new Uint8Array(buffer)
}

/**
 * Lazy zarrita AsyncReadable store backed directly by a File System Access API
 * FileSystemDirectoryHandle. Caches resolved subdirectory handles and reads
 * chunks on demand via `File.slice()` without loading the whole volume into RAM.
 */
export class DirectoryHandleZarrStore implements AsyncReadable {
  private readonly root: FileSystemDirectoryHandle
  private readonly dirCache = new Map<string, Promise<FileSystemDirectoryHandle | undefined>>()

  constructor(root: FileSystemDirectoryHandle) {
    this.root = root
  }

  private getSubdir(segments: readonly string[]): Promise<FileSystemDirectoryHandle | undefined> {
    if (segments.length === 0) return Promise.resolve(this.root)
    const cacheKey = segments.join('/')
    const cached = this.dirCache.get(cacheKey)
    if (cached) return cached
    const promise = (async () => {
      const parent = await this.getSubdir(segments.slice(0, -1))
      if (!parent) return undefined
      try {
        return await parent.getDirectoryHandle(segments[segments.length - 1]!)
      } catch (error) {
        if (isMissingEntryError(error)) return undefined
        this.dirCache.delete(cacheKey)
        throw error
      }
    })()
    this.dirCache.set(cacheKey, promise)
    return promise
  }

  private async resolveFile(key: AbsolutePath, signal?: AbortSignal): Promise<File | undefined> {
    signal?.throwIfAborted()
    const segments = splitZarrKey(key)
    if (segments.length === 0) return undefined
    const fileName = segments[segments.length - 1]!
    const dir = await this.getSubdir(segments.slice(0, -1))
    signal?.throwIfAborted()
    if (!dir) return undefined
    try {
      const handle = await dir.getFileHandle(fileName)
      const file = await handle.getFile()
      signal?.throwIfAborted()
      return file
    } catch (error) {
      if (isMissingEntryError(error)) return undefined
      throw error
    }
  }

  async get(key: AbsolutePath, options?: { signal?: AbortSignal }): Promise<Uint8Array | undefined> {
    const file = await this.resolveFile(key, options?.signal)
    if (!file) return undefined
    const buffer = await file.arrayBuffer()
    options?.signal?.throwIfAborted()
    return new Uint8Array(buffer)
  }

  async getRange(
    key: AbsolutePath,
    range: RangeQuery,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | undefined> {
    const file = await this.resolveFile(key, options?.signal)
    if (!file) return undefined
    return await readRangeFromBlob(file, range, options?.signal)
  }
}

/**
 * Fallback zarrita AsyncReadable store backed by a FileListTree snapshot
 * (for Firefox/Safari without File System Access directory handles).
 */
export class FileListZarrStore implements AsyncReadable {
  private readonly tree: FileListTree
  private readonly prefix: string

  constructor(tree: FileListTree, subPath = '') {
    this.tree = tree
    this.prefix = subPath.replace(/^\/+|\/+$/g, '')
  }

  private resolveKey(key: AbsolutePath): string {
    const segments = splitZarrKey(key)
    return this.prefix ? [this.prefix, ...segments].join('/') : segments.join('/')
  }

  async get(key: AbsolutePath, options?: { signal?: AbortSignal }): Promise<Uint8Array | undefined> {
    options?.signal?.throwIfAborted()
    const rel = this.resolveKey(key)
    if (!rel || !this.tree.hasPath(rel)) return undefined
    try {
      const file = this.tree.getFile(rel)
      const buffer = await file.arrayBuffer()
      options?.signal?.throwIfAborted()
      return new Uint8Array(buffer)
    } catch (error) {
      if (isMissingEntryError(error)) return undefined
      throw error
    }
  }

  async getRange(
    key: AbsolutePath,
    range: RangeQuery,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | undefined> {
    options?.signal?.throwIfAborted()
    const rel = this.resolveKey(key)
    if (!rel || !this.tree.hasPath(rel)) return undefined
    try {
      const file = this.tree.getFile(rel)
      return await readRangeFromBlob(file, range, options?.signal)
    } catch (error) {
      if (isMissingEntryError(error)) return undefined
      throw error
    }
  }
}

export interface DiscoveredLocalZarrGroup {
  path: string
  label: string
  handle?: FileSystemDirectoryHandle
}

async function isOmezarrDirHandle(dir: FileSystemDirectoryHandle): Promise<boolean> {
  for (const name of ['zarr.json', '.zattrs']) {
    try {
      const fh = await dir.getFileHandle(name)
      const text = await (await fh.getFile()).text()
      const json = JSON.parse(text) as Record<string, unknown>
      if (name === 'zarr.json') {
        const attrs = (json.attributes ?? {}) as Record<string, unknown>
        const ome = (attrs.ome ?? {}) as Record<string, unknown>
        if (Array.isArray(attrs.multiscales) || Array.isArray(ome.multiscales)) return true
      } else if (Array.isArray(json.multiscales)) {
        return true
      }
    } catch {
      // Not present or not valid JSON.
    }
  }
  return false
}

/**
 * Bounded discovery of OME-Zarr multiscale groups under a FileSystemDirectoryHandle.
 * Stops descending into a directory once it is recognized as an OME-Zarr group.
 */
export async function discoverLocalOmezarrGroups(
  root: FileSystemDirectoryHandle,
  options: { maxDepth?: number; maxGroups?: number; signal?: AbortSignal } = {},
): Promise<DiscoveredLocalZarrGroup[] & { truncated?: boolean }> {
  const maxDepth = options.maxDepth ?? 3
  const maxGroups = options.maxGroups ?? 64
  const found: DiscoveredLocalZarrGroup[] = []
  let truncated = false

  const walk = async (dir: FileSystemDirectoryHandle, relPath: string, depth: number): Promise<void> => {
    options.signal?.throwIfAborted()
    if (found.length >= maxGroups) {
      truncated = true
      return
    }
    if (await isOmezarrDirHandle(dir)) {
      found.push({
        path: relPath,
        label: relPath || dir.name || 'OME-Zarr',
        handle: dir,
      })
      return
    }
    const children: FileSystemDirectoryHandle[] = []
    const iterableDir = dir as FileSystemDirectoryHandle & {
      values: () => AsyncIterableIterator<FileSystemHandle>
    }
    for await (const entry of iterableDir.values()) {
      options.signal?.throwIfAborted()
      if (entry.kind === 'directory' && !entry.name.startsWith('.')) {
        if (depth >= maxDepth) {
          truncated = true
          return
        }
        children.push(entry as FileSystemDirectoryHandle)
      }
    }
    children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    for (const child of children) {
      if (found.length >= maxGroups) {
        truncated = true
        return
      }
      const nextRel = relPath ? `${relPath}/${child.name}` : child.name
      await walk(child, nextRel, depth + 1)
    }
  }

  await walk(root, '', 0)
  return Object.assign(found, { truncated })
}

/**
 * Bounded discovery of OME-Zarr multiscale groups inside a FileListTree snapshot.
 */
export async function discoverFileListOmezarrGroups(
  tree: FileListTree,
  options: { maxDepth?: number; maxGroups?: number; signal?: AbortSignal } = {},
): Promise<DiscoveredLocalZarrGroup[] & { truncated?: boolean }> {
  const maxDepth = options.maxDepth ?? 3
  const maxGroups = options.maxGroups ?? 64
  const found: DiscoveredLocalZarrGroup[] = []
  let truncated = false

  const isGroup = async (relPath: string): Promise<boolean> => {
    for (const name of ['zarr.json', '.zattrs']) {
      const key = relPath ? `${relPath}/${name}` : name
      if (!tree.hasPath(key)) continue
      try {
        const json = JSON.parse(await tree.getFile(key).text()) as Record<string, unknown>
        if (name === 'zarr.json') {
          const attrs = (json.attributes ?? {}) as Record<string, unknown>
          const ome = (attrs.ome ?? {}) as Record<string, unknown>
          if (Array.isArray(attrs.multiscales) || Array.isArray(ome.multiscales)) return true
        } else if (Array.isArray(json.multiscales)) {
          return true
        }
      } catch {
        // Ignore non-JSON or unreadable files.
      }
    }
    return false
  }

  const walk = async (relPath: string, depth: number): Promise<void> => {
    options.signal?.throwIfAborted()
    if (found.length >= maxGroups) {
      truncated = true
      return
    }
    if (await isGroup(relPath)) {
      found.push({ path: relPath, label: relPath || tree.rootName || 'OME-Zarr' })
      return
    }
    const entries = tree.listDir(relPath).filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.'))
    if (depth >= maxDepth) {
      if (entries.length > 0) truncated = true
      return
    }
    for (const child of entries) {
      if (found.length >= maxGroups) {
        truncated = true
        return
      }
      await walk(child.path, depth + 1)
    }
  }

  await walk('', 0)
  return Object.assign(found, { truncated })
}
