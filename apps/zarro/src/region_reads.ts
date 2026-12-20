import type { ChunkedVolumeFetch, NVSlideTileManifest } from '@niivue/niivue'
import { rank, type AbortableTaskPool, type TaskPriority } from './abortable_task_pool.ts'

type RetainChunk = (until: AbortSignal) => void
export type TrackChunk = (handoff: SliceReadHandoff) => void

export interface ScheduleChunk {
  <T>(
    signal: AbortSignal,
    read: () => Promise<T>,
    track?: TrackChunk,
    requests?: readonly ChunkTask[],
  ): Promise<T>
  priority?(request: ChunkTask): TaskPriority
  handoff?: SliceReadHandoff
}

/**
 * A new slice replaces the old NVSlide before it can join its chunk reads.
 * Bridge that gap from the first native read through the end of decoding.
 * Leave queued requests alone. The store matches exact keys.
 */
export class SliceReadHandoff {
  private readonly active = new Set<RetainChunk>()
  private hold?: AbortController
  private timer?: ReturnType<typeof setTimeout>

  track(retain: RetainChunk, decoded: Promise<unknown>): void {
    // A shard index and its payload can both belong to the same decode.
    if (this.active.has(retain)) return
    this.active.add(retain)
    const release = () => this.active.delete(retain)
    decoded.then(release, release)
  }

  replace(): void {
    if (!this.active.size) return this.cancel()
    const next = new AbortController()
    for (const retain of this.active) retain(next.signal)
    this.cancel()
    this.hold = next
    this.timer = setTimeout(() => this.cancel(), 250)
  }

  cancel(): void {
    clearTimeout(this.timer)
    this.hold?.abort()
    this.hold = undefined
  }
}

export interface RegionRequest extends ChunkedVolumeFetch {
  scheduleChunk?: ScheduleChunk
  displayTile?: NVSlideTileManifest
  normalAxis?: number
}

// Zarrita passes only the abort signal from get() to each native getChunk().
// Keep the scheduler with that signal, without modifying it or retaining
// finished requests. The decoded cache creates its own shared signal on a miss.
export interface ChunkTask {
  signal: AbortSignal
  schedule: ScheduleChunk
  track?: TrackChunk
  tiles?: NVSlideTileManifest[]
  consumers?: Set<ChunkTask | { signal: AbortSignal; schedule?: never }>
  started?: boolean
}

// A side pane can queue hundreds of chunks before the user selects one.
// Rank each live tile in its own slide and level at dispatch time. Merged
// ranges also keep these sets by reference, so late joins remain visible.
export function chunkPriority(requests: readonly ChunkTask[]): TaskPriority {
  let best: TaskPriority = 'fallback'
  for (const request of requests) {
    if (request.signal.aborted) continue
    for (const consumer of request.consumers ?? [request]) {
      if (consumer.signal.aborted) continue
      // A 3D brick or export can join a queued display read. Give it the
      // pool's fair share even after the original tile leaves the view.
      const priority = consumer.schedule?.priority?.(consumer) ?? 'visible'
      if (rank[priority] < rank[best]) best = priority
      if (best === 'centre') return best
    }
  }
  return best
}

const schedulers = new WeakMap<AbortSignal, ChunkTask>()

export function chunkScheduler(signal?: AbortSignal): ChunkTask | undefined {
  return signal && schedulers.get(signal)
}

export async function withChunkScheduler<T>(
  signal: AbortSignal,
  schedule: ScheduleChunk | undefined,
  read: () => Promise<T>,
  track?: TrackChunk,
  demand?: Pick<ChunkTask, 'tiles' | 'consumers'>,
): Promise<T> {
  signal.throwIfAborted()
  if (!schedule) return read()
  schedulers.set(signal, { signal, schedule, track, ...demand })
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
  const tiles = request.displayTile ? [request.displayTile] : undefined
  return withChunkScheduler(signal, request.scheduleChunk, read, undefined, { tiles })
}
