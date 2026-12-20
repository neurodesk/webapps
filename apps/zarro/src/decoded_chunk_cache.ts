import * as zarr from 'zarrita'
import { chunkScheduler, withChunkScheduler, type TrackChunk } from './region_reads.ts'
import { attachAbortableWaiter, type SharedInflight } from './zarr_store.ts'

interface CacheEntry extends SharedInflight<unknown> {
  bytes: number
}

export interface DecodedChunkCacheOptions {
  cache: DecodedChunkCache
  namespace: string
}

function estimatedByteLength(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('data' in value)) {
    return 0
  }
  const data = value.data
  if (ArrayBuffer.isView(data)) return data.byteLength
  if (Array.isArray(data)) {
    return data.reduce(
      (bytes, item) =>
        bytes + (typeof item === 'string' ? item.length * 2 : 8),
      0,
    )
  }
  return 0
}

/** Bounded LRU of decompressed native Zarr chunks. */
export class DecodedChunkCache {
  private readonly entries = new Map<string, CacheEntry>()
  private totalBytes = 0
  private readonly maxBytes: number
  hits = 0
  misses = 0

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
  }

  get byteLength(): number {
    return this.totalBytes
  }

  getOrLoad<Value>(
    key: string,
    signal: AbortSignal | undefined,
    load: (sharedSignal: AbortSignal, track: TrackChunk) => Promise<Value>,
  ): Promise<Value> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      )
    }

    const existing = this.entries.get(key)
    if (existing && (existing.settled || !existing.controller.signal.aborted)) {
      this.hits++
      this.touch(key, existing)
      if (existing.settled) return existing.promise as Promise<Value>
      // On translated grids a neighbour can have queued the centre tile's
      // chunk first. Keep every requesting position for this pane and level
      // until the shared read settles, including late joins to a shard batch.
      const shared = chunkScheduler(existing.controller.signal)
      const incoming = chunkScheduler(signal)
      if (shared?.tiles && incoming?.tiles && shared.schedule === incoming.schedule) {
        for (const tile of incoming.tiles) {
          if (!shared.tiles.includes(tile)) shared.tiles.push(tile)
        }
      }
      return attachAbortableWaiter(
        existing as SharedInflight<Value>,
        signal,
        () => {
          if (this.entries.get(key) === existing) this.entries.delete(key)
        },
      )
    }

    this.misses++
    const controller = new AbortController()
    const retain = (until: AbortSignal) => {
      const current = this.entries.get(key)
      if (current?.controller !== controller || current.settled) return
      // Bridge the whole decode. A response arriving between slices must
      // still populate both caches even while no tile is waiting for it.
      void attachAbortableWaiter(current, until, () => {
        if (this.entries.get(key) === current) this.entries.delete(key)
      }).catch(() => {})
    }
    const track: TrackChunk = handoff => {
      const current = this.entries.get(key)
      if (current?.controller === controller && !current.settled) {
        handoff.track(retain, current.promise)
      }
    }
    const promise = new Promise<Value>((resolve) => {
      resolve(load(controller.signal, track))
    })
    const entry: CacheEntry = {
      controller,
      promise,
      waiters: 0,
      settled: false,
      bytes: 0,
    }
    this.entries.set(key, entry)
    promise.then(
      (value) => {
        if (this.entries.get(key) !== entry) return
        entry.settled = true
        entry.bytes = estimatedByteLength(value)
        this.totalBytes += entry.bytes
        this.touch(key, entry)
        this.evict()
      },
      () => {
        entry.settled = true
        if (this.entries.get(key) === entry) this.entries.delete(key)
      },
    )
    return attachAbortableWaiter(entry as SharedInflight<Value>, signal, () => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
  }

  private touch(key: string, entry: CacheEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private evict(): void {
    while (this.totalBytes > this.maxBytes) {
      const oldest = [...this.entries].find(([, entry]) => entry.settled)
      if (!oldest) return
      const [key, entry] = oldest
      this.entries.delete(key)
      this.totalBytes -= entry.bytes
    }
  }
}

export const withDecodedChunkCaching = zarr.defineArrayExtension(
  (array, options: DecodedChunkCacheOptions) => ({
    getChunk(
      coords: number[],
      readOptions?: zarr.GetOptions,
      chunkOptions?: { useSharedArrayBuffer?: boolean },
    ) {
      const memory = chunkOptions?.useSharedArrayBuffer ? 'shared' : 'local'
      const key = `${options.namespace}\0${coords.join(',')}\0${memory}`
      return options.cache.getOrLoad(
        key,
        readOptions?.signal,
        (sharedSignal, track) => {
          const task = chunkScheduler(readOptions?.signal)
          return withChunkScheduler(
            sharedSignal,
            task?.schedule,
            () => array.getChunk(
              coords,
              { ...readOptions, signal: sharedSignal },
              chunkOptions,
            ),
            track,
            task?.tiles?.slice(),
          )
        },
      )
    },
  }),
)
