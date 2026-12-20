import {
  type AbsolutePath,
  type AsyncReadable,
  defineStoreExtension,
  FetchStore,
  type GetOptions,
  type RangeQuery,
  withMaybeConsolidatedMetadata,
} from 'zarrita'
import { chunkScheduler, type ChunkTask, type ScheduleChunk } from './region_reads.ts'

type ReadResult = Promise<Uint8Array | undefined>

/** Chromium can serialise concurrent byte ranges behind one HTTP cache
 * entry. Keep the first read cacheable and bypass that entry only while
 * another payload for the same object is using it. Zarro's range cache,
 * deduplication and download limits sit above this store. */
export class ConcurrentRangeStore extends FetchStore {
  private readonly cacheReads = new Map<AbsolutePath, number>()
  private readonly defaultCache: RequestCache

  constructor(url: string | URL, options?: ConstructorParameters<typeof FetchStore>[1]) {
    super(url, options)
    this.defaultCache = options?.overrides?.cache ?? 'default'
  }

  override async getRange(
    path: AbsolutePath,
    range: RangeQuery,
    options: RequestInit = {},
  ): ReadResult {
    const cache = options.cache ?? this.defaultCache
    if (cache === 'no-store') return super.getRange(path, range, options)
    const pending = this.cacheReads.get(path) ?? 0
    if (pending && cache === 'default') {
      return super.getRange(path, range, { ...options, cache: 'no-store' })
    }
    this.cacheReads.set(path, pending + 1)
    try {
      // FetchStore resolves after the response body has been read.
      return await super.getRange(path, range, options)
    } finally {
      const remaining = this.cacheReads.get(path)! - 1
      if (remaining) this.cacheReads.set(path, remaining)
      else this.cacheReads.delete(path)
    }
  }
}

export interface SharedInflight<Value> {
  readonly controller: AbortController
  readonly promise: Promise<Value>
  waiters: number
  settled: boolean
}

function defaultAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

export function attachAbortableWaiter<Value>(
  shared: SharedInflight<Value>,
  signal: AbortSignal | undefined,
  onAllAborted: () => void,
): Promise<Value> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? defaultAbortError())
  }
  shared.waiters++
  return new Promise<Value>((resolve, reject) => {
    let done = false
    const finish = (callback: () => void): void => {
      if (done) return
      done = true
      signal?.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => {
      const reason = signal?.reason ?? defaultAbortError()
      finish(() => {
        shared.waiters = Math.max(0, shared.waiters - 1)
        if (shared.waiters === 0 && !shared.settled) {
          onAllAborted()
          shared.controller.abort(reason)
        }
        reject(reason)
      })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    shared.promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
  })
}

function rangeKey(path: AbsolutePath, range: RangeQuery): string {
  if ('suffixLength' in range) return `${path}\0suffix:${range.suffixLength}`
  return `${path}\0range:${range.offset}:${range.length}`
}

type ByteRange = Extract<RangeQuery, { offset: number }>
interface RangePart extends ByteRange {
  path: AbsolutePath
  signal: AbortSignal
  order: number
  task: ChunkTask
  resolve: (value: ReadResult) => void
  reject: (error: unknown) => void
}

const MAX_RANGE_BYTES = 1024 * 1024

// Group only touching ranges from the same shard, pane and level. A batch
// occupies one download slot and retains the positions of its visible tiles.
function adjacentRanges(getRange: NonNullable<AsyncReadable['getRange']>) {
  const batches = new Map<ScheduleChunk, RangePart[]>()

  function enqueue(path: AbsolutePath, range: ByteRange, signal: AbortSignal, task: ChunkTask): ReadResult {
    return new Promise((resolve, reject) => {
      const batch = batches.get(task.schedule) ?? []
      if (!batch.length) {
        batches.set(task.schedule, batch)
        queueMicrotask(() => flush(task.schedule, batch))
      }
      const { offset, length } = range
      batch.push({ offset, length, path, signal, task, resolve, reject, order: batch.length })
    })
  }

  function flush(schedule: ScheduleChunk, batch: RangePart[]) {
    batches.delete(schedule)
    batch.sort((a, b) => {
      if (a.path === b.path) return a.offset - b.offset
      return a.path < b.path ? -1 : 1
    })
    const groups: Array<ByteRange & { path: AbsolutePath; order: number; parts: RangePart[] }> = []
    for (const part of batch) {
      if (part.signal.aborted) {
        part.reject(part.signal.reason)
        continue
      }
      const last = groups.at(-1)
      if (last?.path === part.path && last.offset + last.length === part.offset &&
        last.length + part.length <= MAX_RANGE_BYTES) {
        last.parts.push(part)
        last.order = Math.min(last.order, part.order)
        last.length += part.length
      } else {
        const { path, offset, length, order } = part
        groups.push({ path, offset, length, order, parts: [part] })
      }
    }
    groups.sort((a, b) => a.order - b.order)
    for (const { path, offset, length, parts } of groups) {
      const first = parts[0]
      const read = async (signal: AbortSignal) => {
        signal.throwIfAborted()
        return getRange(path, { offset, length }, { signal })
      }
      if (parts.length === 1) {
        first.resolve(schedule(first.signal, () => read(first.signal), first.task.track, [first.task]))
        continue
      }
      const controller = new AbortController()
      const promise = schedule(controller.signal, async () => {
        // A pan may have removed a middle tile while queued. Regroup the
        // survivors instead of fetching a hole in the new viewport.
        if (parts.some(part => part.signal.aborted)) return null
        const data = await read(controller.signal)
        if (data && data.byteLength !== length) throw new Error('Unexpected Zarr shard range length')
        return data
      }, handoff => {
        for (const part of parts) part.task.track?.(handoff)
      }, parts.map(part => ({ ...part.task, signal: part.signal })))
      const shared = { controller, promise, waiters: 0, settled: false }
      for (const part of parts) {
        const result = attachAbortableWaiter(shared, part.signal, () => {})
        const relative = part.offset - offset
        part.resolve(result.then(data => {
          part.signal.throwIfAborted()
          return data === null
            ? enqueue(path, part, part.signal, part.task)
            : data?.slice(relative, relative + part.length)
        }))
      }
    }
  }
  return enqueue
}

/** Prefer a single consolidated metadata document, with Zarrita's fallback. */
const withDefaultSignal = defineStoreExtension(
  (store: AsyncReadable, signal: AbortSignal) => {
    const getRange = store.getRange?.bind(store)
    const options = (provided?: GetOptions): GetOptions => ({
      ...provided,
      signal: provided?.signal ?? signal,
    })
    return {
      get(path: AbsolutePath, provided?: GetOptions): ReadResult {
        return store.get(path, options(provided))
      },
      ...(getRange && {
        getRange(
          path: AbsolutePath,
          range: RangeQuery,
          provided?: GetOptions,
        ): ReadResult {
          return getRange(path, range, options(provided))
        },
      }),
    }
  },
)

export async function withOptionalConsolidatedMetadata<
  Store extends AsyncReadable,
>(
  store: Store,
  signal?: AbortSignal,
  v3Group = false,
) {
  const readable = signal ? withDefaultSignal(store, signal) : store
  const consolidated = await withMaybeConsolidatedMetadata(readable, {
    format: v3Group ? 'v3' : ['v2', 'v3'],
  })
  return consolidated === readable ? store : consolidated
}

/**
 * Coalesce concurrent reads for the same native Zarr key across independent
 * caller abort signals. Completed reads are deliberately forgotten: the outer
 * byte cache owns durable retention, while this layer closes the window where
 * overlapping bricks or slide tiles all miss that cache before the first native
 * request settles. The underlying read is aborted only when every waiter aborts.
 */
export const withInflightReadDeduplication = defineStoreExtension(
  (store: AsyncReadable) => {
    const pending = new Map<string, SharedInflight<Uint8Array | undefined>>()
    const share = (
      key: string,
      signal: AbortSignal | undefined,
      read: (sharedSignal: AbortSignal) => ReadResult,
      shard?: { path: AbsolutePath; range: ByteRange },
    ): ReadResult => {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? defaultAbortError())
      }
      let entry = pending.get(key)
      if (!entry || entry.controller.signal.aborted) {
        const controller = new AbortController()
        const promise = new Promise<Uint8Array | undefined>((resolve) => {
          const task = chunkScheduler(signal)
          if (task && shard && readAdjacent) {
            resolve(readAdjacent(shard.path, shard.range, controller.signal, task))
            return
          }
          const start = () => {
            controller.signal.throwIfAborted()
            return read(controller.signal)
          }
          resolve(task ? task.schedule(controller.signal, start, task.track, [task]) : start())
        })
        const created: SharedInflight<Uint8Array | undefined> = {
          controller,
          promise,
          waiters: 0,
          settled: false,
        }
        entry = created
        pending.set(key, created)
        const cleanup = (): void => {
          created.settled = true
          if (pending.get(key) === created) pending.delete(key)
        }
        promise.then(cleanup, cleanup)
      }
      const target = entry
      return attachAbortableWaiter(target, signal, () => {
        if (pending.get(key) === target) pending.delete(key)
      })
    }
    const getRange = store.getRange?.bind(store)
    const readAdjacent = getRange && adjacentRanges(getRange)
    return {
      get(path: AbsolutePath, options?: GetOptions): ReadResult {
        return share(`get:${path}`, options?.signal, (sharedSignal) =>
          store.get(path, { ...options, signal: sharedSignal }),
        )
      },
      ...(getRange && {
        getRange(
          path: AbsolutePath,
          range: RangeQuery,
          options?: GetOptions,
        ): ReadResult {
          return share(
            rangeKey(path, range),
            options?.signal,
            (sharedSignal) => getRange(path, range, { ...options, signal: sharedSignal }),
            'offset' in range && Object.keys(options ?? {}).every(key => key === 'signal')
              ? { path, range }
              : undefined,
          )
        },
      }),
    }
  },
)
