import type { NVSlide } from '@niivue/niivue'
import type { VolumePlane, VolumePlaneSource, VolumeRgbPlaneSource } from './volume_plane_source.ts'

export interface SliceView {
  slide: NVSlide
  source: VolumePlaneSource | VolumeRgbPlaneSource
  // A batched overview and a native grid have different tile boundaries.
  cachedLevel: number | null
}

interface StoredSlice {
  view: SliceView
  plane: VolumePlane
  bytes: number
}

/** Share a single byte limit so a large zoomed slice can use an idle pane's space. */
export class RecentSlices {
  private readonly views = new Map<string, StoredSlice>()
  private readonly budget: number
  private bytes = 0

  constructor(budget: number) {
    this.budget = budget
  }

  has(plane: VolumePlane): boolean {
    for (const entry of this.views.values()) {
      if (entry.plane === plane) return true
    }
    return false
  }

  private remove(key: string): SliceView | undefined {
    const entry = this.views.get(key)
    if (entry) {
      this.views.delete(key)
      this.bytes -= entry.bytes
    }
    return entry?.view
  }

  take(plane: VolumePlane, index: number, cachedLevel: number | null): SliceView | undefined {
    const view = this.remove(`${plane}:${index}`)
    if (view && view.cachedLevel !== cachedLevel) {
      view.slide.dispose()
      return undefined
    }
    return view
  }

  put(plane: VolumePlane, index: number, view: SliceView): void {
    const { slide, source } = view
    const key = `${plane}:${index}`
    const bytes = slide.cacheBytes
    this.remove(key)?.slide.dispose()
    // Only settled slides have a stable byte count. Never keep work alive
    // for a slice the user has already left.
    if (slide.pendingCount || slide.stats.failures || !bytes || bytes > this.budget) {
      slide.dispose()
      return
    }
    if ('releasePlaneBuffers' in source) source.releasePlaneBuffers()
    const siblings = [...this.views].filter(([, entry]) => entry.plane === plane)
    if (siblings.length >= 8) this.remove(siblings[0][0])?.slide.dispose()
    for (const oldest of this.views.keys()) {
      if (this.bytes + bytes <= this.budget) break
      this.remove(oldest)?.slide.dispose()
    }
    this.views.set(key, { plane, view, bytes })
    this.bytes += bytes
  }

  clear(plane: VolumePlane): void {
    for (const [key, entry] of this.views) {
      if (entry.plane === plane) this.remove(key)?.slide.dispose()
    }
  }
}
