import type {
  ChunkedVolumeSource,
  NVSlideLevelManifest,
  NVSlideManifest,
  NVSlideTileManifest,
  NVSlideTileSamples,
  SlideSourceHost,
  SlideTileSource,
} from '@niivue/niivue'
import type { RegionRequest, ScheduleChunk } from './region_reads.ts'
import type { CachedPlane, PlaneCache } from './plane_cache.ts'

export type Shape3 = [number, number, number]
export type VolumeAxis = 0 | 1 | 2
export type VolumePlane = 'axial' | 'sagittal' | 'coronal'

export interface PlaneDefinition {
  readonly plane: VolumePlane
  readonly uAxis: VolumeAxis
  readonly vAxis: VolumeAxis
  readonly normalAxis: VolumeAxis
  readonly label: string
}

export const PLANE_DEFINITIONS = {
  axial: {
    plane: 'axial',
    uAxis: 0,
    vAxis: 1,
    normalAxis: 2,
    label: 'Axial',
  },
  sagittal: {
    plane: 'sagittal',
    uAxis: 1,
    vAxis: 2,
    normalAxis: 0,
    label: 'Sagittal',
  },
  coronal: {
    plane: 'coronal',
    uAxis: 0,
    vAxis: 2,
    normalAxis: 1,
    label: 'Coronal',
  },
} as const satisfies Record<VolumePlane, PlaneDefinition>

export interface RgbaPlaneChunkSource extends ChunkedVolumeSource {
  /** Preferred display tiles derived from storage chunks, in viewer X/Y/Z order. */
  readonly tileShapes?: readonly Shape3[]
  /** Levels where a full axial view already reads the entire volume into cache. */
  readonly sharedOverviewLevels?: readonly boolean[]
  readonly planeCache?: PlaneCache
  onPlaneHit?(bytes: Uint8Array): void
  fetchRgbaChunk?(request: RegionRequest): Promise<Uint8Array>
}

export interface VolumePlaneSourceOptions {
  id: string
  name: string
  plane: VolumePlane
  index: number
  window: readonly [number, number]
  tileSize?: number
  /** Last complete axial overview, whose native chunks also span this slice. */
  cachedLevel?: number | null
  scheduleForLevel?: (level: number) => ScheduleChunk
}

export interface PlaneViewportExportLevel {
  level: number
  shape: Shape3
  spacing: Shape3
}

export interface PlaneViewportSlideBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface PlaneViewportExportOptions {
  plane: VolumePlane
  level: PlaneViewportExportLevel
  baseShape: Shape3
  baseNormalIndex: number
  manifestWidth: number
  manifestHeight: number
  slideBounds: PlaneViewportSlideBounds
}

const bytesPerVoxelFor = (datatypeCode: number): number => {
  if (datatypeCode === 2) return 1
  if (datatypeCode === 512) return 2
  throw new Error(
    `NVSlide supports uint8 and uint16 volumes, not datatype ${datatypeCode}`,
  )
}

/**
 * NVSlide's channel window; it needs calMax > calMin, as the old CPU path's
 * one-step minimum span did.
 */
export const windowFor = (
  window: readonly [number, number],
): { calMin: number; calMax: number } => ({
  calMin: window[0],
  calMax: window[1] > window[0] ? window[1] : window[0] + 1,
})

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

export function planeSliceIndex(
  baseIndex: number,
  baseCount: number,
  levelCount: number,
): number {
  return Math.min(
    levelCount - 1,
    Math.max(0, Math.floor(((baseIndex + 0.5) * levelCount) / baseCount)),
  )
}

function axisRangeFromSlideBounds(
  minSlide: number,
  maxSlide: number,
  manifestExtent: number,
  voxelCount: number,
): { origin: number; size: number } {
  const safeExtent =
    Number.isFinite(manifestExtent) && manifestExtent > 0
      ? manifestExtent
      : voxelCount
  const first = Math.min(minSlide, maxSlide)
  const last = Math.max(minSlide, maxSlide)
  const unclampedOrigin = Math.floor((first / safeExtent) * voxelCount)
  const origin = clamp(unclampedOrigin, 0, Math.max(0, voxelCount - 1))
  const unclampedEnd = Math.ceil((last / safeExtent) * voxelCount)
  const end = clamp(unclampedEnd, origin + 1, voxelCount)
  return { origin, size: end - origin }
}

export function planeViewportExportGeometry(
  options: PlaneViewportExportOptions,
): PlaneViewportExportLevel & { origin: Shape3 } {
  const definition = PLANE_DEFINITIONS[options.plane]
  const origin: Shape3 = [0, 0, 0]
  const shape: Shape3 = [1, 1, 1]
  const uRange = axisRangeFromSlideBounds(
    options.slideBounds.minX,
    options.slideBounds.maxX,
    options.manifestWidth,
    options.level.shape[definition.uAxis],
  )
  const vRange = axisRangeFromSlideBounds(
    options.slideBounds.minY,
    options.slideBounds.maxY,
    options.manifestHeight,
    options.level.shape[definition.vAxis],
  )
  origin[definition.uAxis] = uRange.origin
  shape[definition.uAxis] = uRange.size
  origin[definition.vAxis] = vRange.origin
  shape[definition.vAxis] = vRange.size

  const normalCount = options.level.shape[definition.normalAxis]
  const baseNormalCount = options.baseShape[definition.normalAxis]
  const normalIndex = planeSliceIndex(
    options.baseNormalIndex,
    baseNormalCount,
    normalCount,
  )
  const cropFraction = Math.min(
    1,
    Math.max(
      uRange.size / options.level.shape[definition.uAxis],
      vRange.size / options.level.shape[definition.vAxis],
    ),
  )
  const normalSize = Math.max(
    1,
    Math.min(normalCount, Math.ceil(normalCount * cropFraction)),
  )
  origin[definition.normalAxis] = clamp(
    Math.round(normalIndex - normalSize * 0.5),
    0,
    normalCount - normalSize,
  )
  shape[definition.normalAxis] = normalSize

  return {
    level: options.level.level,
    shape,
    spacing: options.level.spacing,
    origin,
  }
}

export function planeChunkRequest(
  definition: PlaneDefinition,
  level: NVSlideLevelManifest,
  tile: NVSlideTileManifest,
  normalIndex: number,
  bytesPerVoxel: number,
): RegionRequest {
  const texOrigin: Shape3 = [0, 0, 0]
  const texDims: Shape3 = [1, 1, 1]
  texOrigin[definition.uAxis] = tile.x * (level.tileWidth ?? tile.width)
  texOrigin[definition.vAxis] = tile.y * (level.tileHeight ?? tile.height)
  texOrigin[definition.normalAxis] = normalIndex
  texDims[definition.uAxis] = tile.width
  texDims[definition.vAxis] = tile.height
  return {
    levelIndex: level.index,
    displayTile: tile,
    normalAxis: definition.normalAxis,
    texOrigin,
    texDims,
    bytesPerVoxel,
  }
}

export function planeTileSamples(
  voxels: Uint8Array,
  bytesPerVoxel: number,
  width: number,
  height: number,
): NVSlideTileSamples {
  const count = width * height
  const expected = count * bytesPerVoxel
  if (voxels.byteLength !== expected) {
    throw new Error(
      `Plane tile returned ${voxels.byteLength} bytes; expected ${expected}`,
    )
  }
  const copy = voxels.slice()
  const samples = bytesPerVoxel === 1
    ? copy
    : new Uint16Array(copy.buffer, 0, count)
  return {
    samples,
    width,
    height,
    bitsStored: bytesPerVoxel * 8,
    planes: 1,
  }
}

// A 256 px tile can span dozens of native chunks and is unpaintable until
// the last one arrives. Follow the storage grid on each in-plane axis, while
// grouping tiny chunks to bound the number of manifest entries and GPU tiles.
function tileExtent(size: number, chunk?: number): number {
  if (!chunk) return 256
  const minimum = Math.max(32, Math.ceil(size / 512))
  return Math.min(256, Math.ceil(minimum / chunk) * chunk)
}

// A fine level can have tens of thousands of tiles. Share only their static
// rectangles across slices, leaving levels, channels and pixels per slide.
const tileGrids = new WeakMap<RgbaPlaneChunkSource, Map<string, NVSlideTileManifest[]>>()

function planeLevels(
  volume: RgbaPlaneChunkSource,
  { uAxis, vAxis }: PlaneDefinition,
  options: VolumePlaneSourceOptions,
  codec: 'raw-gray' | 'raw-rgba',
  bitsStored: number,
): NVSlideLevelManifest[] {
  const levels: NVSlideLevelManifest[] = []
  let grids = tileGrids.get(volume)
  if (!grids) {
    grids = new Map()
    tileGrids.set(volume, grids)
  }
  const base = volume.levels[0]
  for (const [index, level] of volume.levels.entries()) {
    const width = level.shape[uAxis]
    const height = level.shape[vAxis]
    const tileShape = volume.tileShapes?.[index]
    const nativeWidth = options.tileSize ?? tileExtent(width, tileShape?.[uAxis])
    const nativeHeight = options.tileSize ?? tileExtent(height, tileShape?.[vAxis])
    // Batch GPU uploads of a cached slice without changing the pyramid
    // available for subsequent zooms.
    const batch = options.cachedLevel === index && options.tileSize === undefined
    const tileWidth = batch ? 256 : nativeWidth
    const tileHeight = batch ? 256 : nativeHeight
    const columns = Math.ceil(width / tileWidth)
    const rows = Math.ceil(height / tileHeight)
    const key = `${width},${height},${tileWidth},${tileHeight}`
    let tiles = grids.get(key)
    if (!tiles) {
      tiles = []
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < columns; x++) {
          tiles.push(Object.freeze({
            x,
            y,
            width: Math.min(tileWidth, width - x * tileWidth),
            height: Math.min(tileHeight, height - y * tileHeight),
          }))
        }
      }
      Object.freeze(tiles)
      grids.set(key, tiles)
    }
    levels.push({
      index,
      width,
      height,
      downsample: Math.max(base.shape[uAxis] / width, base.shape[vAxis] / height),
      tileWidth,
      tileHeight,
      columns,
      rows,
      codec,
      bitsStored,
      tiles,
    })
    if (width <= nativeWidth && height <= nativeHeight) break
  }
  return levels
}

export class VolumePlaneSource implements SlideTileSource {
  readonly manifest: NVSlideManifest

  private readonly bytesPerVoxel: number
  private readonly definition: PlaneDefinition
  private readonly planeForLevel: number[]
  private readonly volume: RgbaPlaneChunkSource
  private readonly cachedPlanes = new Map<number, CachedPlane | null>()
  private readonly planeOnlyLevels = new Set<number>()
  private readonly scheduleForLevel?: VolumePlaneSourceOptions['scheduleForLevel']
  private host: SlideSourceHost | null = null

  constructor(
    volume: RgbaPlaneChunkSource,
    options: VolumePlaneSourceOptions,
  ) {
    this.volume = volume
    this.scheduleForLevel = options.scheduleForLevel
    const base = volume.levels[0]
    if (!base) throw new Error('The volume source has no pyramid levels')
    this.definition = PLANE_DEFINITIONS[options.plane]
    const baseCount = base.shape[this.definition.normalAxis]
    if (options.index < 0 || options.index >= baseCount) {
      throw new Error(
        `${this.definition.label} plane ${options.index} is outside the volume`,
      )
    }

    this.bytesPerVoxel = bytesPerVoxelFor(volume.datatypeCode)
    const bitsStored = this.bytesPerVoxel * 8
    const tileSize = options.tileSize ?? 256
    const inPlaneSpacing = [
      base.spacing[this.definition.uAxis],
      base.spacing[this.definition.vAxis],
    ].map((value) => Number.isFinite(value) && value > 0 ? value : 1)
    const spacingUnit = Math.min(...inPlaneSpacing)
    const manifestWidth =
      base.shape[this.definition.uAxis] * inPlaneSpacing[0] / spacingUnit
    const manifestHeight =
      base.shape[this.definition.vAxis] * inPlaneSpacing[1] / spacingUnit

    const levels = planeLevels(
      volume,
      this.definition,
      options,
      'raw-gray',
      bitsStored,
    )
    this.planeForLevel = levels.map(({ index }) =>
      planeSliceIndex(
        options.index,
        baseCount,
        volume.levels[index].shape[this.definition.normalAxis],
      ),
    )

    this.manifest = {
      id: options.id,
      name: options.name,
      format: 'zarro-volume-plane',
      width: manifestWidth,
      height: manifestHeight,
      tileSize,
      dtype: this.bytesPerVoxel === 1 ? 'uint8' : 'uint16',
      channels: 'gray',
      displayYAxis: 'up',
      levels,
      channelInfo: [{
        name: options.name,
        colormap: 'gray',
        window: windowFor(options.window),
        active: true,
      }],
    }
  }

  bind(host: SlideSourceHost): void {
    this.host = host
  }

  fetchTileBytes(): Promise<Uint8Array> {
    return Promise.reject(
      new Error('VolumePlaneSource serves samples (fetchTileSamples)'),
    )
  }

  usedPlaneCache(level: number): boolean {
    return this.planeOnlyLevels.has(level)
  }

  releasePlaneBuffers(): void {
    // Match the grid we would use after reopening a saved plane. An
    // incomplete assembly or failed write must not switch a native grid.
    for (const [level, plane] of this.cachedPlanes) {
      if (plane?.persisted) this.planeOnlyLevels.add(level)
    }
    this.cachedPlanes.clear()
  }

  private cachedPlane(level: NVSlideLevelManifest, index: number): CachedPlane | null {
    const cache = this.volume.planeCache
    if (!cache) return null
    const existing = this.cachedPlanes.get(level.index)
    if (existing !== undefined) return existing
    const result = cache.open({
      level,
      plane: this.definition.plane,
      index,
      shape: this.volume.levels[level.index].shape,
      bytesPerVoxel: this.bytesPerVoxel,
    })
    // NVSlide may be showing a fallback while the next level loads.
    if (this.cachedPlanes.size >= 2) this.cachedPlanes.delete(this.cachedPlanes.keys().next().value!)
    this.cachedPlanes.set(level.index, result)
    return result
  }

  async fetchTileSamples(
    level: NVSlideLevelManifest,
    tile: NVSlideTileManifest,
    channels: readonly number[],
    signal?: AbortSignal,
  ): Promise<NVSlideTileSamples> {
    if (channels.length === 0) {
      return {
        samples: new Uint8Array(0),
        width: tile.width,
        height: tile.height,
        bitsStored: this.bytesPerVoxel * 8,
        planes: 0,
      }
    }
    const normalIndex = this.planeForLevel[level.index]
    if (normalIndex === undefined) {
      throw new Error(`Missing pyramid level ${level.index}`)
    }
    const request = planeChunkRequest(
      this.definition,
      level,
      tile,
      normalIndex,
      this.bytesPerVoxel,
    )
    request.signal = signal
    if (signal && this.scheduleForLevel) request.scheduleChunk = this.scheduleForLevel(level.index)
    const label = `L${level.index}/${tile.x}/${tile.y}`
    this.host?.pushRangeEvent({ label, status: 'pending' })
    let voxels: Uint8Array
    try {
      signal?.throwIfAborted()
      const cache = this.cachedPlane(level, normalIndex)
      const stored = cache && await cache.read(tile, signal)
      if (stored) {
        this.planeOnlyLevels.add(level.index)
        voxels = stored
        this.volume.onPlaneHit?.(stored)
      } else {
        voxels = await this.volume.fetchChunk(request)
        signal?.throwIfAborted()
        cache?.record(tile, voxels)
      }
    } catch (error) {
      this.host?.updateRangeEvent(label, signal?.aborted ? 'aborted' : 'failed')
      throw error
    }
    this.host?.addWireBytes(voxels.byteLength)
    this.host?.updateRangeEvent(label, 'hit')
    return planeTileSamples(
      voxels,
      this.bytesPerVoxel,
      tile.width,
      tile.height,
    )
  }

  dispose(): void {
    this.cachedPlanes.clear()
    this.host = null
  }
}

/**
 * True-colour RGB plane source for NVSlide. Intentionally omits
 * `fetchTileSamples` so NVSlide invokes `fetchTileBytes` and decodes `raw-rgba`
 * tiles directly as sRGB ImageBitmaps without scalar windowing.
 */
export class VolumeRgbPlaneSource implements SlideTileSource {
  readonly manifest: NVSlideManifest

  private readonly definition: PlaneDefinition
  private readonly planeForLevel: number[]
  private readonly volume: RgbaPlaneChunkSource
  private readonly scheduleForLevel?: VolumePlaneSourceOptions['scheduleForLevel']
  private host: SlideSourceHost | null = null

  constructor(
    volume: RgbaPlaneChunkSource,
    options: VolumePlaneSourceOptions,
  ) {
    if (!volume.fetchRgbaChunk) {
      throw new Error('VolumeRgbPlaneSource requires fetchRgbaChunk')
    }
    this.volume = volume
    this.scheduleForLevel = options.scheduleForLevel
    const base = volume.levels[0]
    if (!base) throw new Error('The volume source has no pyramid levels')
    this.definition = PLANE_DEFINITIONS[options.plane]
    const baseCount = base.shape[this.definition.normalAxis]
    if (options.index < 0 || options.index >= baseCount) {
      throw new Error(
        `${this.definition.label} plane ${options.index} is outside the volume`,
      )
    }

    const tileSize = options.tileSize ?? 256
    const inPlaneSpacing = [
      base.spacing[this.definition.uAxis],
      base.spacing[this.definition.vAxis],
    ].map((value) => (Number.isFinite(value) && value > 0 ? value : 1))
    const spacingUnit = Math.min(...inPlaneSpacing)
    const manifestWidth =
      (base.shape[this.definition.uAxis] * inPlaneSpacing[0]) / spacingUnit
    const manifestHeight =
      (base.shape[this.definition.vAxis] * inPlaneSpacing[1]) / spacingUnit

    const levels = planeLevels(
      volume,
      this.definition,
      options,
      'raw-rgba',
      8,
    )
    this.planeForLevel = levels.map(({ index }) =>
      planeSliceIndex(
        options.index,
        baseCount,
        volume.levels[index].shape[this.definition.normalAxis],
      ),
    )

    this.manifest = {
      id: options.id,
      name: options.name,
      format: 'zarro-volume-plane',
      width: manifestWidth,
      height: manifestHeight,
      tileSize,
      dtype: 'uint8',
      channels: 'rgb',
      displayYAxis: 'up',
      levels,
    }
  }

  bind(host: SlideSourceHost): void {
    this.host = host
  }

  async fetchTileBytes(
    level: NVSlideLevelManifest,
    tile: NVSlideTileManifest,
    label: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const normalIndex = this.planeForLevel[level.index]
    if (normalIndex === undefined) {
      throw new Error(`Missing pyramid level ${level.index}`)
    }
    const request = planeChunkRequest(
      this.definition,
      level,
      tile,
      normalIndex,
      1,
    )
    request.signal = signal
    if (signal && this.scheduleForLevel) request.scheduleChunk = this.scheduleForLevel(level.index)
    const eventLabel = label || `L${level.index}/${tile.x}/${tile.y}`
    this.host?.pushRangeEvent({ label: eventLabel, status: 'pending' })
    let rgba: Uint8Array
    try {
      rgba = await this.volume.fetchRgbaChunk!(request)
      signal?.throwIfAborted()
    } catch (error) {
      this.host?.updateRangeEvent(
        eventLabel,
        signal?.aborted ? 'aborted' : 'failed',
      )
      throw error
    }
    const expectedBytes = tile.width * tile.height * 4
    if (rgba.byteLength !== expectedBytes) {
      this.host?.updateRangeEvent(eventLabel, 'failed')
      throw new Error(
        `RGB plane tile returned ${rgba.byteLength} bytes; expected ${expectedBytes}`,
      )
    }
    this.host?.addWireBytes(rgba.byteLength)
    this.host?.updateRangeEvent(eventLabel, 'hit')
    return rgba
  }

  dispose(): void {
    this.host = null
  }
}
