import type { NVSlide } from '@niivue/niivue'

const MAX_INTERVAL_MS = 95
const MAX_NEW_BYTES = 192 * 1024

type TileProgress = Pick<NVSlide, 'cacheBytes' | 'pendingCount' | 'stats'>

/** Combine small tile arrivals between animation frames, independently per pane. */
export class TileDrawBatch {
  private viewChanged = true
  private deadline = 0
  private byteLimit = 0
  private timer?: ReturnType<typeof setTimeout>

  private cancelTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  invalidateView(): void {
    this.cancelTimer()
    this.viewChanged = true
  }

  /** Check at frame time, after NVSlide has finished updating its load queue. */
  defer(slide: TileProgress, requestFrame: () => void): boolean {
    const delay = this.deadline - performance.now()
    if (
      this.viewChanged || !slide.pendingCount || delay <= 0 ||
      slide.stats.decodedBytes >= this.byteLimit
    ) {
      this.cancelTimer()
      return false
    }
    // An earlier tile completion can still schedule a frame and beat this timer.
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      requestFrame()
    }, Math.ceil(delay))
    return true
  }

  didDraw(slide: TileProgress): void {
    // After navigation, leave the first tile free to paint over any fallback.
    const batching = !this.viewChanged && slide.cacheBytes > 0 && slide.pendingCount > 0
    this.viewChanged = false
    this.deadline = batching ? performance.now() + MAX_INTERVAL_MS : 0
    // Decoded bytes keep increasing even when the live cache evicts older tiles.
    this.byteLimit = slide.stats.decodedBytes + MAX_NEW_BYTES
  }
}
