import {
  type AbsolutePath,
  type AsyncReadable,
  defineStoreExtension,
  type GetOptions,
  type RangeQuery,
  withMaybeConsolidatedMetadata,
} from 'zarrita'
import { chunkScheduler } from './region_reads.ts'

type ReadResult = Promise<Uint8Array | undefined>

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
) {
  const readable = signal ? withDefaultSignal(store, signal) : store
  const consolidated = await withMaybeConsolidatedMetadata(readable, {
    format: ['v2', 'v3'],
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
    ): ReadResult => {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? defaultAbortError())
      }
      let entry = pending.get(key)
      if (!entry || entry.controller.signal.aborted) {
        const controller = new AbortController()
        const promise = new Promise<Uint8Array | undefined>((resolve) => {
          const schedule = chunkScheduler(signal)
          const start = () => {
            controller.signal.throwIfAborted()
            return read(controller.signal)
          }
          resolve(schedule ? schedule(controller.signal, start) : start())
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
            (sharedSignal) =>
              getRange(path, range, { ...options, signal: sharedSignal }),
          )
        },
      }),
    }
  },
)
