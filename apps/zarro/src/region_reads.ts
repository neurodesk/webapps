import type { ChunkedVolumeFetch } from '@niivue/niivue'
import type { AbortableTaskPool } from './abortable_task_pool.ts'

export type ScheduleChunk = <T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) => Promise<T>

export interface RegionRequest extends ChunkedVolumeFetch {
  scheduleChunk?: ScheduleChunk
}

// Zarrita passes only the abort signal from get() to each native getChunk().
// Keep the scheduler with that signal, without modifying it or retaining
// finished requests. The decoded cache creates its own shared signal on a miss.
const schedulers = new WeakMap<AbortSignal, ScheduleChunk>()

export function chunkScheduler(signal?: AbortSignal): ScheduleChunk | undefined {
  return signal && schedulers.get(signal)
}

export async function withChunkScheduler<T>(
  signal: AbortSignal,
  schedule: ScheduleChunk | undefined,
  read: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  if (!schedule) return read()
  schedulers.set(signal, schedule)
  try {
    return await read()
  } finally {
    // A cached decoded chunk can retain its controller for the life of the
    // source. Release the pane and its priority callback once loading finishes.
    schedulers.delete(signal)
  }
}

export function readRegion(
  pool: AbortableTaskPool,
  request: RegionRequest,
  signal: AbortSignal,
  read: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  // Keep 3D brick concurrency bounded. NVSlide already bounds tiles per pane.
  // Queue only their uncached native reads, so a hit never waits for the wire.
  if (!request.scheduleChunk) return pool.run(signal, read)
  return withChunkScheduler(signal, request.scheduleChunk, read)
}
