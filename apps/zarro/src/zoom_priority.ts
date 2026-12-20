import type { NVSlide, NVSlideScreen } from '@niivue/niivue'
import type { ChunkTask } from './region_reads.ts'

type VisibleTiles = NonNullable<NVSlide['lastVisibleTiles']>
const visibleKeys = new WeakMap<VisibleTiles, Set<number>>()

// The same slide can pan without changing level. Avoid walking its full
// tile list for every queued chunk each time a download slot opens.
export function isVisibleRequest(view: VisibleTiles | null, request: ChunkTask): boolean {
  if (!view?.level || !request.tiles) return true
  const width = view.level.width
  let keys = visibleKeys.get(view)
  if (!keys) {
    keys = new Set(view.tiles.map(({ tile }) => tile.y * width + tile.x))
    visibleKeys.set(view, keys)
  }
  return request.tiles.some(tile => keys.has(tile.y * width + tile.x))
}

export interface ZoomPriority {
  readonly level: number
  release(): void
  priority(requests: readonly ChunkTask[]): 'centre' | 'pointer' | 'nearby' | 'active'
}

/** Give the centre and the visible detail under the wheel an early read.
 * Keep this claim through deferred I/O. The view shares the same loads. */
export function prioritiseZoom(
  slide: NVSlide,
  screen: NVSlideScreen,
  anchor: { x: number; y: number },
): ZoomPriority | null {
  if (anchor.x < 0 || anchor.x >= screen.widthCss ||
    anchor.y < 0 || anchor.y >= screen.heightCss) return null
  const { tiles } = slide.visibleTiles(screen)
  const dpr = screen.devicePixelRatio ?? 1
  const midX = screen.widthCss * dpr / 2
  const midY = screen.heightCss * dpr / 2
  const x = anchor.x * dpr
  const y = anchor.y * dpr
  const radius = 6 * dpr
  const contains = (tile: typeof tiles[number], px: number, py: number) =>
    tile.screenX <= px && px < tile.screenX + tile.screenWidth &&
    tile.screenY <= py && py < tile.screenY + tile.screenHeight
  const target = tiles.find(tile => contains(tile, x, y))
  if (!target) return null
  const centre = tiles.find(tile => contains(tile, midX, midY))
  const nearby = tiles.filter(tile => tile !== centre && tile !== target &&
    tile.screenX < x + radius && tile.screenX + tile.screenWidth > x - radius &&
    tile.screenY < y + radius && tile.screenY + tile.screenHeight > y - radius)
  const wanted = centre && centre !== target ? [centre, target] : [target]
  const neighbours = nearby.slice(0, 3)
  wanted.push(...neighbours)
  const owner = slide.createRequestOwner('readout')
  owner.want(wanted, slide.screenToSlide(screen.widthCss / 2, screen.heightCss / 2, screen))
  return {
    level: target.level.index,
    release: () => owner.release(),
    // A later wheel step can move the centre within the same pyramid level.
    // Re-rank reads from earlier steps that are still visible and queued.
    priority(requests) {
      const covers = (candidate: typeof target) =>
        requests.some(request => !request.signal.aborted && request.tiles?.some(tile =>
          tile.x === candidate.tile.x && tile.y === candidate.tile.y))
      if (centre && covers(centre)) return 'centre'
      if (covers(target)) return 'pointer'
      return neighbours.some(covers) ? 'nearby' : 'active'
    },
  }
}
