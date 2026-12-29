import {
  NVSlide,
  SlideRenderer,
  type NVSlideScreen,
} from '@niivue/niivue'
import './nvslide_view.css'
import type { AbortableTaskPool } from './abortable_task_pool.ts'
import { chunkPriority, SliceReadHandoff, type ScheduleChunk } from './region_reads.ts'
import { TileDrawBatch } from './tile_draw_batch.ts'
import { RecentSlices, type SliceView } from './recent_slices.ts'
import { isVisibleRequest, prioritiseZoom, type ZoomPriority } from './zoom_priority.ts'
import type { ColorModel } from './rgb_omezarr.ts'
import { formatPhysicalLengthMM } from './em_support.ts'
import {
  PLANE_DEFINITIONS,
  VolumePlaneSource,
  VolumeRgbPlaneSource,
  planeSliceIndex,
  windowFor,
  type PlaneDefinition,
  type RgbaPlaneChunkSource,
  type Shape3,
  type VolumePlane,
  type VolumePlaneSourceOptions,
} from './volume_plane_source.ts'
import {
  formatMeasuredDistance,
  measurementFromSlidePoints,
  measurementIndexAtSlidePoint,
  measurementSegmentOnPlane,
  type NvSlideMeasurement,
  type NvSlideMeasurementGeometry,
  type NvSlideMeasurementSegment,
  type NvSlidePoint,
} from './nvslide_measurement.ts'
import {
  captureNvSlideFraming,
  projectNvSlideFraming,
  type NvSlideFraming,
  type NvSlideFramingSpace,
} from './nvslide_viewport.ts'
import type { NvSlideShareSnapshotV1 } from './nvslide_share_state.ts'

export type Fraction3 = readonly [number, number, number]

export type NvSlideViewState =
  | { kind: 'hidden' }
  | { kind: 'unavailable'; reason: string }
  | {
      kind: 'ready'
      source: RgbaPlaneChunkSource
      tileReads: AbortableTaskPool
      sourceId: string
      sourceName: string
      colorModel?: ColorModel
      window: readonly [number, number]
      crosshair: Fraction3
      zoom: number
      showCrosshair: boolean
      showScaleBar: boolean
      interactionMode: 'navigation' | 'measurement'
      measurements: readonly NvSlideMeasurement[]
    }

export interface NvSlideMeasurementCreation extends NvSlideMeasurement {
  plane: VolumePlane
  slicePosition: number
}

export interface NvSlidePaneView {
  plane: VolumePlane
  sourceId: string
  sourceLevelIndex: number
  baseNormalIndex: number
  manifestWidth: number
  manifestHeight: number
  slideBounds: {
    minX: number
    maxX: number
    minY: number
    maxY: number
  }
}

export interface NvSlideViewEvents {
  onCrosshairChange(crosshair: Fraction3, plane: VolumePlane): void
  onMeasurementCreate(measurement: NvSlideMeasurementCreation): void
  onMeasurementRemove(index: number): void
  onPlanesReady?(source: RgbaPlaneChunkSource): void
  onActivePaneChange?(pane: NvSlidePaneView | null): void
}

export interface NvSlideViewHandle {
  update(state: NvSlideViewState): void
  activePaneView(): NvSlidePaneView | null
  navigationSnapshot(): NvSlideShareSnapshotV1 | null
  dispose(): void
}

interface PaneIdentity {
  source: RgbaPlaneChunkSource
  sourceId: string
  normalIndex: number
}

interface NavigationPointerGesture {
  kind: 'navigation'
  id: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  distance: number
}

interface MeasurementPointerGesture {
  kind: 'measurement'
  id: number
  startClientX: number
  startClientY: number
  start: NvSlidePoint
  current: NvSlidePoint
  distance: number
}

type PointerGesture = NavigationPointerGesture | MeasurementPointerGesture

interface PaneRuntime {
  readonly definition: PlaneDefinition
  readonly element: HTMLElement
  readonly canvas: HTMLCanvasElement
  readonly crosshair: HTMLElement
  readonly measurements: SVGSVGElement
  readonly scaleBar: HTMLElement
  readonly scaleBarLine: HTMLElement
  readonly scaleBarLabel: HTMLElement
  readonly loading: HTMLOutputElement
  readonly status: HTMLOutputElement
  readonly cacheBytes: number
  readonly tileDraws: TileDrawBatch
  readonly sliceReads: SliceReadHandoff
  gl: WebGL2RenderingContext | null
  renderer: SlideRenderer | null
  source: SliceView['source'] | null
  cachedLevel: number | null
  zoomAnchor: { x: number; y: number } | null
  zoomPriority: ZoomPriority | null
  viewDirty: boolean
  slide: NVSlide | null
  identity: PaneIdentity | null
  retainedFraming: NvSlideFraming | null
  lastScale: number | null
  frame: number
  generation: number
  pointer: PointerGesture | null
  slideChange: (() => void) | null
}

const CACHE_BYTES: Record<VolumePlane, number> = {
  axial: 128 * 1024 * 1024,
  sagittal: 64 * 1024 * 1024,
  coronal: 64 * 1024 * 1024,
}

const SVG_NS = 'http://www.w3.org/2000/svg'

const clampFraction = (value: number): number =>
  Math.min(1, Math.max(0, value))

const niceScaleLength = (targetMM: number): number => {
  if (!Number.isFinite(targetMM) || targetMM <= 0) return 1
  const exponent = Math.floor(Math.log10(targetMM))
  const magnitude = 10 ** exponent
  const normalized = targetMM / magnitude
  const factor = normalized >= 5 ? 5 : normalized >= 2 ? 2 : 1
  return factor * magnitude
}

const formatScaleLength = formatPhysicalLengthMM

const screenFor = (canvas: HTMLCanvasElement): NVSlideScreen => {
  const rect = canvas.getBoundingClientRect()
  return {
    widthCss: Math.max(1, rect.width),
    heightCss: Math.max(1, rect.height),
    devicePixelRatio: window.devicePixelRatio || 1,
  }
}

const framingSpaceFor = (
  slide: NVSlide,
  screen: NVSlideScreen,
): NvSlideFramingSpace => ({
  manifestWidth: slide.manifest.width,
  manifestHeight: slide.manifest.height,
  fitScale: slide.fitScaleFor(screen),
})

const normalIndexFor = (
  definition: PlaneDefinition,
  crosshair: Fraction3,
  shape: readonly [number, number, number],
): number => {
  const count = shape[definition.normalAxis]
  return Math.min(
    count - 1,
    Math.max(
      0,
      Math.round(clampFraction(crosshair[definition.normalAxis]) * (count - 1)),
    ),
  )
}

const sameIdentity = (
  left: PaneIdentity | null,
  right: PaneIdentity,
): boolean =>
  left?.source === right.source &&
  left.sourceId === right.sourceId &&
  left.normalIndex === right.normalIndex

export const mountNvSlideView = (
  root: HTMLElement,
  events: NvSlideViewEvents,
  initialNavigation: NvSlideShareSnapshotV1 | null = null,
): NvSlideViewHandle => {
  let state: NvSlideViewState = { kind: 'hidden' }
  let disposed = false
  let activePlane: VolumePlane = initialNavigation?.activePlane ?? 'axial'
  const recent = new RecentSlices(32 * 1024 * 1024)

  const panes: PaneRuntime[] = (['axial', 'sagittal', 'coronal'] as const).map(
    (plane): PaneRuntime => {
      const element = root.querySelector<HTMLElement>(`[data-plane="${plane}"]`)
      if (!element) throw new Error(`Missing NVSlide ${plane} pane`)
      const canvas = element.querySelector<HTMLCanvasElement>('.nvslide-canvas')
      const crosshair = element.querySelector<HTMLElement>('.nvslide-crosshair')
      const measurements = element.querySelector<SVGSVGElement>('.nvslide-measurements')
      const scaleBar = element.querySelector<HTMLElement>('.nvslide-scale-bar')
      const scaleBarLine = element.querySelector<HTMLElement>('.nvslide-scale-bar-line')
      const scaleBarLabel = element.querySelector<HTMLElement>('.nvslide-scale-bar-label')
      const loading = element.querySelector<HTMLOutputElement>('.nvslide-pane-loading')
      const status = element.querySelector<HTMLOutputElement>('.nvslide-pane-status')
      if (
        !canvas ||
        !crosshair ||
        !measurements ||
        !scaleBar ||
        !scaleBarLine ||
        !scaleBarLabel ||
        !loading ||
        !status
      ) {
        throw new Error(`The NVSlide ${plane} pane is incomplete`)
      }
      return {
        definition: PLANE_DEFINITIONS[plane],
        element,
        canvas,
        crosshair,
        measurements,
        scaleBar,
        scaleBarLine,
        scaleBarLabel,
        loading,
        status,
        cacheBytes: CACHE_BYTES[plane],
        tileDraws: new TileDrawBatch(),
        sliceReads: new SliceReadHandoff(),
        gl: null,
        renderer: null,
        source: null,
        cachedLevel: null,
        zoomAnchor: null,
        zoomPriority: null,
        viewDirty: false,
        slide: null,
        identity: null,
        retainedFraming: initialNavigation?.framings[plane] ?? null,
        lastScale: null,
        frame: 0,
        generation: 0,
        pointer: null,
        slideChange: null,
      }
    },
  )

  const paneViewFor = (pane: PaneRuntime): NvSlidePaneView | null => {
    if (!pane.slide || !pane.identity) return null
    const screen = screenFor(pane.canvas)
    // A restored slide's last draw can predate the current framing.
    const level = (pane.lastScale === null ? null : pane.slide.lastVisibleTiles?.level) ??
      pane.slide.selectLevel(screen)
    if (!level) return null
    const topLeft = pane.slide.screenToSlide(0, 0, screen)
    const bottomRight = pane.slide.screenToSlide(
      screen.widthCss,
      screen.heightCss,
      screen,
    )
    return {
      plane: pane.definition.plane,
      sourceId: pane.identity.sourceId,
      sourceLevelIndex: level.index,
      baseNormalIndex: pane.identity.normalIndex,
      manifestWidth: pane.slide.manifest.width,
      manifestHeight: pane.slide.manifest.height,
      slideBounds: {
        minX: Math.min(topLeft.x, bottomRight.x),
        maxX: Math.max(topLeft.x, bottomRight.x),
        minY: Math.min(topLeft.y, bottomRight.y),
        maxY: Math.max(topLeft.y, bottomRight.y),
      },
    }
  }

  const activePaneView = (): NvSlidePaneView | null => {
    const pane = panes.find(({ definition }) => definition.plane === activePlane)
    return pane ? paneViewFor(pane) : null
  }

  const navigationSnapshot = (): NvSlideShareSnapshotV1 | null => {
    const framings = panes.map((pane) =>
      pane.slide
        ? captureNvSlideFraming(
            pane.slide.viewport,
            framingSpaceFor(pane.slide, screenFor(pane.canvas)),
          )
        : pane.retainedFraming,
    )
    const [axial, sagittal, coronal] = framings
    if (!axial || !sagittal || !coronal) return null
    return {
      version: 1,
      activePlane,
      framings: { axial, sagittal, coronal },
    }
  }

  const notifyActivePaneChange = (): void => {
    events.onActivePaneChange?.(activePaneView())
  }

  const setActivePane = (pane: PaneRuntime): void => {
    if (activePlane === pane.definition.plane) return
    activePlane = pane.definition.plane
    for (const candidate of panes) {
      if (candidate !== pane) cancelZoomPriority(candidate)
      candidate.element.dataset.active =
        candidate.definition.plane === activePlane ? 'true' : 'false'
    }
    notifyActivePaneChange()
  }

  const updateCrosshair = (pane: PaneRuntime, screen: NVSlideScreen): void => {
    const slide = pane.slide
    if (!slide || state.kind !== 'ready') {
      pane.crosshair.hidden = true
      return
    }
    pane.crosshair.hidden = !state.showCrosshair
    if (!state.showCrosshair) return
    const rect = slide.screenRectForSlide(screen)
    const dpr = screen.devicePixelRatio ?? 1
    const u = clampFraction(state.crosshair[pane.definition.uAxis])
    const v = clampFraction(state.crosshair[pane.definition.vAxis])
    pane.crosshair.style.setProperty(
      '--crosshair-x',
      `${(rect.x + rect.width * u) / dpr}px`,
    )
    pane.crosshair.style.setProperty(
      '--crosshair-y',
      `${(rect.y + rect.height * (1 - v)) / dpr}px`,
    )
  }

  const updateScaleBar = (pane: PaneRuntime, screen: NVSlideScreen): void => {
    const slide = pane.slide
    if (!slide || state.kind !== 'ready' || !state.showScaleBar) {
      pane.scaleBar.hidden = true
      return
    }
    const base = state.source.levels[0]
    const spacing = base?.spacing
    const horizontalSpacing = spacing?.[pane.definition.uAxis] ?? 1
    const verticalSpacing = spacing?.[pane.definition.vAxis] ?? horizontalSpacing
    const spacingUnit = Math.min(horizontalSpacing, verticalSpacing)
    if (!Number.isFinite(spacingUnit) || spacingUnit <= 0) {
      pane.scaleBar.hidden = true
      return
    }
    const targetCss = Math.min(120, Math.max(40, screen.widthCss * 0.22))
    const physicalTarget = (targetCss / slide.viewport.scale) * spacingUnit
    const physicalLength = niceScaleLength(physicalTarget)
    const widthCss = (physicalLength / spacingUnit) * slide.viewport.scale
    if (!Number.isFinite(widthCss) || widthCss < 8) {
      pane.scaleBar.hidden = true
      return
    }
    pane.scaleBarLine.style.width = `${widthCss}px`
    pane.scaleBarLabel.textContent = formatScaleLength(physicalLength)
    pane.scaleBar.hidden = false
  }

  const centerPaneOnCrosshair = (
    pane: PaneRuntime,
    crosshair: Fraction3,
  ): void => {
    if (!pane.slide) return
    centerSlideOnCrosshair(pane.slide, pane.definition, crosshair)
  }

  const centerSlideOnCrosshair = (
    slide: NVSlide,
    definition: PlaneDefinition,
    crosshair: Fraction3,
  ): void => {
    slide.setViewport({
      ...slide.viewport,
      centerX:
        clampFraction(crosshair[definition.uAxis]) * slide.manifest.width,
      centerY:
        clampFraction(crosshair[definition.vAxis]) * slide.manifest.height,
    })
  }

  const measurementGeometryFor = (
    pane: PaneRuntime,
  ): NvSlideMeasurementGeometry | null => {
    if (state.kind !== 'ready' || !pane.slide || !pane.identity) return null
    const base = state.source.levels[0]
    if (!base) return null
    return {
      plane: pane.definition.plane,
      shape: [base.shape[0], base.shape[1], base.shape[2]],
      spacing: [base.spacing[0], base.spacing[1], base.spacing[2]],
      normalIndex: pane.identity.normalIndex,
      manifestWidth: pane.slide.manifest.width,
      manifestHeight: pane.slide.manifest.height,
    }
  }

  const screenPointForSlide = (
    pane: PaneRuntime,
    point: NvSlidePoint,
    screen: NVSlideScreen,
  ): NvSlidePoint | null => {
    if (!pane.slide) return null
    const rect = pane.slide.screenRectForSlide(screen)
    const dpr = screen.devicePixelRatio ?? 1
    return {
      x:
        (rect.x +
          rect.width * (point.x / pane.slide.manifest.width)) /
        dpr,
      y:
        (rect.y +
          rect.height * (1 - point.y / pane.slide.manifest.height)) /
        dpr,
    }
  }

  const svgLine = (
    start: NvSlidePoint,
    end: NvSlidePoint,
    className: string,
  ): SVGLineElement => {
    const line = document.createElementNS(SVG_NS, 'line')
    line.setAttribute('x1', String(start.x))
    line.setAttribute('y1', String(start.y))
    line.setAttribute('x2', String(end.x))
    line.setAttribute('y2', String(end.y))
    line.setAttribute('class', className)
    return line
  }

  const measurementGroup = (
    pane: PaneRuntime,
    segment: NvSlideMeasurementSegment,
    distance: number,
    draft: boolean,
    screen: NVSlideScreen,
  ): SVGGElement | null => {
    const start = screenPointForSlide(pane, segment.start, screen)
    const end = screenPointForSlide(pane, segment.end, screen)
    if (!start || !end) return null
    const group = document.createElementNS(SVG_NS, 'g')
    const draftClass = draft ? ' nvslide-measurement-draft' : ''
    group.append(svgLine(
      start,
      end,
      `nvslide-measurement-line${draftClass}`,
    ))
    const dx = end.x - start.x
    const dy = end.y - start.y
    const length = Math.hypot(dx, dy)
    if (length > 0) {
      const capX = (-dy / length) * 6
      const capY = (dx / length) * 6
      group.append(
        svgLine(
          { x: start.x - capX, y: start.y - capY },
          { x: start.x + capX, y: start.y + capY },
          `nvslide-measurement-cap${draftClass}`,
        ),
        svgLine(
          { x: end.x - capX, y: end.y - capY },
          { x: end.x + capX, y: end.y + capY },
          `nvslide-measurement-cap${draftClass}`,
        ),
      )
    }
    const label = document.createElementNS(SVG_NS, 'text')
    label.setAttribute('x', String((start.x + end.x) * 0.5))
    label.setAttribute('y', String((start.y + end.y) * 0.5 - 8))
    label.setAttribute(
      'class',
      `nvslide-measurement-label${draftClass}`,
    )
    label.textContent = formatMeasuredDistance(distance)
    group.append(label)
    return group
  }

  const updateMeasurements = (pane: PaneRuntime, frameScreen?: NVSlideScreen): void => {
    if (
      state.kind !== 'ready' ||
      !pane.slide ||
      (!state.measurements.length && pane.pointer?.kind !== 'measurement')
    ) {
      if (pane.measurements.childElementCount) pane.measurements.replaceChildren()
      return
    }
    const geometry = measurementGeometryFor(pane)
    if (!geometry) {
      pane.measurements.replaceChildren()
      return
    }
    const screen = frameScreen ?? screenFor(pane.canvas)
    pane.measurements.setAttribute(
      'viewBox',
      `0 0 ${screen.widthCss} ${screen.heightCss}`,
    )
    const groups: SVGGElement[] = []
    for (const measurement of state.measurements) {
      const segment = measurementSegmentOnPlane(measurement, geometry)
      if (!segment) continue
      const group = measurementGroup(
        pane,
        segment,
        measurement.distance,
        false,
        screen,
      )
      if (group) groups.push(group)
    }
    if (pane.pointer?.kind === 'measurement') {
      const draft = measurementFromSlidePoints(
        pane.pointer.start,
        pane.pointer.current,
        geometry,
      )
      const segment = measurementSegmentOnPlane(draft, geometry)
      if (segment) {
        const group = measurementGroup(
          pane,
          segment,
          draft.distance,
          true,
          screen,
        )
        if (group) groups.push(group)
      }
    }
    pane.measurements.replaceChildren(...groups)
  }

  const axialOverviewLevel = (source: RgbaPlaneChunkSource): number | null => {
    const axial = panes[0]
    if (!source.sharedOverviewLevels || axial.identity?.source !== source) return null
    const view = paneViewFor(axial)
    if (!view || !source.sharedOverviewLevels[view.sourceLevelIndex]) return null
    const { minX, minY, maxX, maxY } = view.slideBounds
    return minX <= 0 && minY <= 0 && maxX >= view.manifestWidth && maxY >= view.manifestHeight
      ? view.sourceLevelIndex
      : null
  }

  const shareAxialOverview = (pane: PaneRuntime, screen: NVSlideScreen): void => {
    const { slide, identity } = pane
    if (!slide || !identity || pane.definition.plane === 'axial') return
    if (slide.levelChoice !== 'auto') slide.setLevelChoice('auto')
    const overview = axialOverviewLevel(identity.source)
    if (overview === null) return
    // A secondary pane can use the next finer level when its native chunks
    // are already needed by the overview in the main pane.
    const level = slide.selectLevel(screen)
    if (level && level.index === overview + 1) {
      slide.setLevelChoice(overview)
    }
  }

  const updateOverlays = (pane: PaneRuntime, screen: NVSlideScreen): void => {
    updateCrosshair(pane, screen)
    updateScaleBar(pane, screen)
    updateMeasurements(pane, screen)
  }

  const cancelZoomPriority = (pane: PaneRuntime): void => {
    pane.zoomAnchor = null
    pane.zoomPriority?.release()
    pane.zoomPriority = null
  }

  const syncPaneTiles = (
    pane: PaneRuntime,
    screen: NVSlideScreen,
    forceShare = false,
  ): void => {
    if (!pane.slide) return
    if (forceShare || pane.lastScale !== pane.slide.viewport.scale) {
      shareAxialOverview(pane, screen)
      pane.lastScale = pane.slide.viewport.scale
    }
    if (pane.zoomAnchor) {
      const next = prioritiseZoom(pane.slide, screen, pane.zoomAnchor)
      pane.zoomPriority?.release()
      pane.zoomPriority = next
      pane.zoomAnchor = null
    }
    pane.viewDirty = false
  }

  const syncPendingViews = (): void => {
    if (disposed || root.hidden) return
    for (const pane of panes) {
      if (!pane.viewDirty || !pane.slide || !pane.renderer || !pane.gl || pane.gl.isContextLost()) {
        continue
      }
      const screen = screenFor(pane.canvas)
      syncPaneTiles(pane, screen)
      pane.slide.requestVisibleTiles(screen)
      if (!pane.slide.pendingCount) cancelZoomPriority(pane)
    }
  }

  const drawPane = (pane: PaneRuntime): void => {
    pane.frame = 0
    if (!pane.slide || !pane.renderer || !pane.gl || pane.gl.isContextLost() || root.hidden) return
    if (pane.tileDraws.defer(pane.slide, () => scheduleFrame(pane))) return
    const screen = screenFor(pane.canvas)
    const dpr = screen.devicePixelRatio ?? 1
    const width = Math.max(1, Math.round(screen.widthCss * dpr))
    const height = Math.max(1, Math.round(screen.heightCss * dpr))
    const resized = pane.canvas.width !== width || pane.canvas.height !== height
    const previousLevel = pane.element.dataset.level
    const previousFraming = pane.element.dataset.framing
    if (pane.canvas.width !== width) pane.canvas.width = width
    if (pane.canvas.height !== height) pane.canvas.height = height
    syncPaneTiles(pane, screen, resized)
    if (pane.slide.pendingCount && !pane.slide.cacheBytes) {
      // A reslice already queued its first tiles. Keep that request current
      // without drawing hundreds of empty quads. Never show the old slice
      // behind the new crosshair while waiting for pixels.
      pane.slide.requestVisibleTiles(screen)
      const gl = pane.gl
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.disable(gl.SCISSOR_TEST)
      gl.colorMask(true, true, true, true)
      gl.clearColor(...pane.slide.backgroundColor)
      gl.clear(gl.COLOR_BUFFER_BIT)
    } else {
      pane.renderer.render([pane.slide], screen)
    }
    pane.tileDraws.didDraw(pane.slide)
    updateOverlays(pane, screen)
    const level = pane.slide.lastVisibleTiles?.level ?? pane.slide.selectLevel(screen)
    pane.element.dataset.level = level ? String(level.index) : ''
    const framing = captureNvSlideFraming(
      pane.slide.viewport,
      framingSpaceFor(pane.slide, screen),
    )
    if (framing) {
      pane.element.dataset.framing = [
        framing.centerU,
        framing.centerV,
        framing.zoomOverFit,
      ].map((value) => value.toFixed(9)).join(',')
    } else {
      delete pane.element.dataset.framing
    }
    const pendingCount = pane.slide.pendingCount
    if (!pendingCount) cancelZoomPriority(pane)
    pane.element.dataset.pending = String(pendingCount)
    pane.element.dataset.cacheBytes = String(pane.slide.cacheBytes)
    pane.element.dataset.tileRequests = String(pane.slide.stats.requested)
    pane.loading.value = pendingCount > 0
      ? `${pendingCount} tile${pendingCount === 1 ? '' : 's'} loading`
      : ''
    pane.loading.hidden = pendingCount === 0
    const source = pane.identity?.source
    if (source?.planeCache && panes.every(p =>
      p.identity?.source === source && p.slide?.pendingCount === 0 && p.slide.cacheBytes > 0,
    )) events.onPlanesReady?.(source)
    // Tile arrival alone does not change the export geometry or active level.
    if (
      pane.definition.plane === activePlane &&
      (resized ||
        previousLevel !== pane.element.dataset.level ||
        previousFraming !== pane.element.dataset.framing)
    ) notifyActivePaneChange()
  }

  const scheduleFrame = (pane: PaneRuntime): void => {
    if (pane.frame === 0 && !disposed) {
      pane.frame = requestAnimationFrame(() => drawPane(pane))
    }
  }

  const requestDraw = (pane: PaneRuntime, anchor?: { x: number; y: number }): void => {
    // Keep the last visible focus until the next frame replaces it. A long
    // gesture's download deadline can fall between two animation frames.
    if (!anchor) cancelZoomPriority(pane)
    pane.zoomAnchor = anchor ?? null
    pane.viewDirty = true
    // User input must also promote an already queued tile-only frame.
    pane.tileDraws.invalidateView()
    scheduleFrame(pane)
  }

  const ensureRenderer = (pane: PaneRuntime): boolean => {
    if (pane.renderer && pane.gl) return true
    const gl = pane.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
    })
    if (!gl) {
      pane.status.value = 'NVSlide needs WebGL 2.'
      return false
    }
    if (gl.isContextLost()) return false
    // One texture LRU per pane, shared by active and recent slices. The raw
    // pool comes out of the total and lets window changes reuse GPU samples.
    const renderer = new SlideRenderer({
      maxTileTextureBytes: 128 * 1024 * 1024,
      maxRawPoolBytes: 32 * 1024 * 1024,
    })
    renderer.init(gl)
    pane.gl = gl
    pane.renderer = renderer
    return true
  }

  const checkpointPaneFraming = (pane: PaneRuntime): void => {
    if (!pane.slide) return
    const framing = captureNvSlideFraming(
      pane.slide.viewport,
      framingSpaceFor(pane.slide, screenFor(pane.canvas)),
    )
    if (framing) pane.retainedFraming = framing
  }

  const releasePaneResources = (
    pane: PaneRuntime,
    destroyRenderer: boolean,
    reslice?: { sameSlab: boolean; restoring: boolean },
  ): void => {
    const { slide, source, identity, cachedLevel } = pane
    const interrupted = !!slide?.pendingCount
    pane.tileDraws.invalidateView()
    if (pane.frame !== 0) cancelAnimationFrame(pane.frame)
    pane.frame = 0
    if (slide && pane.slideChange) {
      slide.removeEventListener('change', pane.slideChange)
    }
    cancelZoomPriority(pane)
    pane.viewDirty = false
    if (reslice?.sameSlab && interrupted) pane.sliceReads.replace()
    else pane.sliceReads.cancel()
    pane.source = null
    pane.cachedLevel = null
    pane.slide = null
    pane.lastScale = null
    pane.slideChange = null
    pane.identity = null
    if (reslice && !interrupted && slide && source && identity) {
      recent.put(pane.definition.plane, identity.normalIndex, { slide, source, cachedLevel })
    } else {
      slide?.dispose()
    }
    if (!reslice) recent.clear(pane.definition.plane)
    // Don't fill the GPU cache with discarded slices during fast scrubbing
    // or when even one zoomed slice exceeds the inactive byte budget.
    if (!reslice?.restoring && !recent.has(pane.definition.plane)) {
      pane.renderer?.clearTextures()
    }
    if (destroyRenderer) {
      pane.renderer?.destroy()
      pane.renderer = null
      pane.gl = null
    }
  }

  const disposePane = (
    pane: PaneRuntime,
    destroyRenderer: boolean,
    resetFraming: boolean,
  ): void => {
    if (resetFraming) pane.retainedFraming = null
    else checkpointPaneFraming(pane)
    releasePaneResources(pane, destroyRenderer)
    pane.crosshair.hidden = true
    pane.measurements.replaceChildren()
    pane.scaleBar.hidden = true
    pane.loading.hidden = true
    pane.loading.value = ''
    delete pane.element.dataset.level
    delete pane.element.dataset.framing
    pane.element.dataset.pending = '0'
    pane.element.dataset.cacheBytes = '0'
  }

  const applyWindow = (
    pane: PaneRuntime,
    window: readonly [number, number],
  ): void => {
    const slide = pane.slide
    if (!slide) return
    if (
      pane.element.dataset.colorModel === 'rgb' ||
      pane.element.dataset.colorModel === 'label'
    ) {
      delete pane.element.dataset.window
      return
    }
    const { calMin, calMax } = windowFor(window)
    const channel = slide.channels[0]
    if (channel && (channel.calMin !== calMin || channel.calMax !== calMax)) {
      slide.setChannel(0, { calMin, calMax })
    }
    pane.element.dataset.window = `${window[0]}:${window[1]}`
  }

  const createSlice = (
    pane: PaneRuntime,
    ready: Extract<NvSlideViewState, { kind: 'ready' }>,
    identity: PaneIdentity,
    cachedLevel: number | null,
    colorModel: ColorModel,
  ): SliceView => {
    const { tileReads } = ready
    // A scheduler identifies one pane and level. Range batches never mix
    // target tiles with fallback coverage or work from a different pane.
    const schedules = ready.source.levels.map((_, level) => {
      const target = () => pane.slide?.lastVisibleTiles?.level?.index ?? level
      const schedule: ScheduleChunk = async (signal, read, track, requests = []) => {
        // A new view may request coarse coverage while the target is being
        // assembled from cached chunks. Let one draw cancel that fallback
        // before it takes a download slot. Missing target chunks start now.
        if (level > target()) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          })
        }
        return tileReads.run(signal, () => {
          signal.throwIfAborted()
          track?.(pane.sliceReads)
          return read()
        }, () => chunkPriority(requests))
      }
      schedule.handoff = pane.sliceReads
      schedule.priority = request => {
        // The source is specific to this slice. Also demote requests
        // outside the current viewport after a pan at the same level.
        if (pane.source !== source || level !== target()) return 'fallback'
        if (pane.slide && !isVisibleRequest(pane.slide.lastVisibleTiles, request)) return 'fallback'
        if (pane.definition.plane !== activePlane) return 'visible'
        return pane.zoomPriority?.level === level
          ? pane.zoomPriority.priority([request])
          : 'active'
      }
      return schedule
    })
    const sourceOptions: VolumePlaneSourceOptions = {
      id: `${ready.sourceId}-${pane.definition.plane}-${identity.normalIndex}-g${pane.generation}`,
      name: `${ready.sourceName} · ${pane.definition.label} ${identity.normalIndex + 1}`,
      plane: pane.definition.plane,
      index: identity.normalIndex,
      window: ready.window,
      cachedLevel,
      scheduleForLevel: level => schedules[level],
    }
    const source =
      colorModel !== 'gray'
        ? new VolumeRgbPlaneSource(ready.source, sourceOptions)
        : new VolumePlaneSource(ready.source, sourceOptions)
    try {
      const slide = NVSlide.fromSource(source, {
        maxCacheBytes: pane.cacheBytes,
        // Two display tiles can share a native chunk on a translated grid.
        // Keep enough visible work available to fill the shared download pool.
        maxConcurrentLoads: 2 * tileReads.capacity,
        maxScale: 64,
        targetScreenPixelsPerTilePixel: 0.75,
        backgroundColor: [0.01, 0.015, 0.015, 1],
        placeholderColor: [0.03, 0.04, 0.04, 1],
      })
      return { source, slide, cachedLevel }
    } catch (error) {
      // NVSlide takes ownership only once construction succeeds.
      source.dispose()
      throw error
    }
  }

  const buildPane = (
    pane: PaneRuntime,
    ready: Extract<NvSlideViewState, { kind: 'ready' }>,
    identity: PaneIdentity,
  ): void => {
    const previous = pane.identity
    const reslice = previous?.source === identity.source && previous.sourceId === identity.sourceId &&
      previous.normalIndex !== identity.normalIndex
    const level = (pane.lastScale === null ? undefined : pane.slide?.lastVisibleTiles?.level?.index) ??
      pane.slide?.selectLevel(screenFor(pane.canvas))?.index
    const axis = pane.definition.normalAxis
    const slab = level === undefined ? undefined : ready.source.tileShapes?.[level]?.[axis]
    let sameSlab = false
    if (reslice && level !== undefined && slab !== undefined && slab > 0) {
      const base = ready.source.levels[0].shape[axis]
      const size = ready.source.levels[level].shape[axis]
      const chunk = (index: number) => Math.floor(planeSliceIndex(index, base, size) / slab)
      sameSlab = chunk(previous.normalIndex) === chunk(identity.normalIndex)
    }
    const overview =
      pane.definition.plane === 'axial' && pane.slide?.pendingCount === 0 && pane.slide.cacheBytes > 0
        ? axialOverviewLevel(ready.source)
        : null
    // A complete stored slice says nothing about adjacent slices. Keep small
    // centre-first tiles until the actual 3D chunks have been read.
    const cachedLevel = overview !== null && pane.source instanceof VolumePlaneSource &&
      pane.source.usedPlaneCache(overview) ? null : overview
    checkpointPaneFraming(pane)
    if (!ensureRenderer(pane)) {
      releasePaneResources(pane, false)
      return
    }
    const colorModel: ColorModel =
      (ready.colorModel === 'rgb' || ready.colorModel === 'label') &&
      ready.source.fetchRgbaChunk
        ? ready.colorModel
        : 'gray'
    const restored = reslice ? recent.take(pane.definition.plane, identity.normalIndex, cachedLevel) : undefined
    try {
      releasePaneResources(pane, false, reslice ? { sameSlab, restoring: !!restored } : undefined)
    } catch (error) {
      restored?.slide.dispose()
      throw error
    }
    pane.generation += 1
    const { slide, source } = restored ?? createSlice(pane, ready, identity, cachedLevel, colorModel)
    pane.source = source
    pane.slide = slide
    pane.cachedLevel = cachedLevel
    const screen = screenFor(pane.canvas)
    const restoredViewport = pane.retainedFraming
      ? projectNvSlideFraming(
          pane.retainedFraming,
          framingSpaceFor(slide, screen),
        )
      : null
    if (restoredViewport) {
      slide.setViewport(restoredViewport)
    } else {
      slide.fitToScreen(screen)
      slide.setViewport({
        ...slide.viewport,
        scale: Math.min(
          slide.maxScale,
          slide.fitScaleFor(screen) * Math.max(0.01, ready.zoom),
        ),
      })
      centerSlideOnCrosshair(slide, pane.definition, ready.crosshair)
    }
    slide.clampViewport(screen)
    const generation = pane.generation
    const slideChange = (): void => {
      if (pane.generation !== generation) return
      scheduleFrame(pane)
    }
    slide.addEventListener('change', slideChange)
    pane.slideChange = slideChange
    pane.identity = identity
    pane.retainedFraming = null
    pane.status.value = ''
    delete pane.element.dataset.framing
    pane.element.dataset.slice = String(identity.normalIndex)
    pane.element.dataset.generation = String(pane.generation)
    pane.element.dataset.colorModel = colorModel
    applyWindow(pane, ready.window)
    // Join matching reads before the next frame. Across slabs let the
    // frame coalesce rapid input so unrendered slices never start I/O.
    if (sameSlab || cachedLevel !== null) {
      shareAxialOverview(pane, screen)
      slide.requestVisibleTiles(screen)
    }
    requestDraw(pane)
  }

  const updateReady = (
    ready: Extract<NvSlideViewState, { kind: 'ready' }>,
    previous: NvSlideViewState,
  ): void => {
    root.hidden = false
    root.setAttribute('aria-hidden', 'false')
    root.dataset.interaction = ready.interactionMode
    const base = ready.source.levels[0]
    if (!base) {
      for (const pane of panes) {
        disposePane(pane, false, false)
        pane.status.value = 'This volume has no pyramid levels.'
      }
      return
    }
    for (const pane of panes) {
      const identity: PaneIdentity = {
        source: ready.source,
        sourceId: ready.sourceId,
        normalIndex: normalIndexFor(
          pane.definition,
          ready.crosshair,
          base.shape as Shape3,
        ),
      }
      try {
        const rebuild = !sameIdentity(pane.identity, identity)
        if (rebuild) {
          buildPane(pane, ready, identity)
        } else {
          applyWindow(pane, ready.window)
        }
        if (
          !rebuild &&
          pane.slide &&
          previous.kind === 'ready' &&
          previous.zoom !== ready.zoom
        ) {
          const screen = screenFor(pane.canvas)
          pane.slide.setViewport({
            ...pane.slide.viewport,
            scale: Math.min(
              pane.slide.maxScale,
              pane.slide.fitScaleFor(screen) * Math.max(0.01, ready.zoom),
            ),
          })
          pane.slide.clampViewport(screen)
        }
        // A fitted pane already shows the entire plane. Moving its crosshair
        // only moves the overlays, so leave its textures and viewport alone.
        if (
          !rebuild && pane.slide && previous.kind === 'ready' &&
          previous.zoom === ready.zoom &&
          previous.window[0] === ready.window[0] && previous.window[1] === ready.window[1]
        ) {
          const screen = screenFor(pane.canvas)
          if (pane.slide.viewport.scale <= pane.slide.fitScaleFor(screen)) {
            // A queued tile batch must not delay a crosshair or ruler change.
            updateOverlays(pane, screen)
            continue
          }
        }
        // Stepping through slices changes only the normal. Keep the region
        // the user has zoomed or panned to, even with the crosshair offscreen.
        const { uAxis, vAxis } = pane.definition
        if (
          previous.kind === 'ready' &&
          (previous.crosshair[uAxis] !== ready.crosshair[uAxis] ||
            previous.crosshair[vAxis] !== ready.crosshair[vAxis])
        ) {
          centerPaneOnCrosshair(pane, ready.crosshair)
        }
        requestDraw(pane)
      } catch (error) {
        disposePane(pane, false, false)
        pane.status.value = error instanceof Error ? error.message : String(error)
      }
    }
  }

  const update = (next: NvSlideViewState): void => {
    if (disposed) return
    const previous = state
    state = next
    if (next.kind === 'hidden') {
      root.hidden = true
      root.setAttribute('aria-hidden', 'true')
      delete root.dataset.interaction
      for (const pane of panes) {
        disposePane(pane, true, true)
        pane.status.value = ''
      }
      notifyActivePaneChange()
      return
    }
    if (next.kind === 'unavailable') {
      root.hidden = false
      root.setAttribute('aria-hidden', 'false')
      delete root.dataset.interaction
      for (const pane of panes) {
        disposePane(pane, true, false)
        pane.status.value = next.reason
      }
      notifyActivePaneChange()
      return
    }
    updateReady(next, previous)
  }

  const slidePointForEvent = (
    pane: PaneRuntime,
    event: { clientX: number; clientY: number },
    clampToManifest: boolean,
  ): NvSlidePoint | null => {
    if (!pane.slide) return null
    const rect = pane.canvas.getBoundingClientRect()
    const point = pane.slide.screenToSlide(
      event.clientX - rect.left,
      event.clientY - rect.top,
      screenFor(pane.canvas),
    )
    const width = pane.slide.manifest.width
    const height = pane.slide.manifest.height
    if (
      !clampToManifest &&
      (point.x < 0 || point.x > width || point.y < 0 || point.y > height)
    ) {
      return null
    }
    return {
      x: Math.min(width, Math.max(0, point.x)),
      y: Math.min(height, Math.max(0, point.y)),
    }
  }

  for (const pane of panes) {
    pane.element.dataset.active =
      pane.definition.plane === activePlane ? 'true' : 'false'
    pane.canvas.addEventListener('webglcontextlost', event => {
      if (disposed) return
      event.preventDefault()
      cancelZoomPriority(pane)
      recent.clear(pane.definition.plane)
      pane.renderer?.destroy()
      pane.renderer = null
      pane.gl = null
    })
    pane.canvas.addEventListener('webglcontextrestored', () => {
      if (disposed || state.kind !== 'ready') return
      // A reslice during context loss may have replaced the active plane.
      if (!pane.slide) updateReady(state, state)
      else if (ensureRenderer(pane)) requestDraw(pane)
    })
    pane.canvas.addEventListener('focus', () => {
      setActivePane(pane)
    })
    pane.canvas.addEventListener('pointerdown', (event) => {
      if (!pane.slide || state.kind !== 'ready') return
      setActivePane(pane)
      pane.canvas.focus({ preventScroll: true })
      if (state.interactionMode === 'measurement') {
        const start = slidePointForEvent(pane, event, false)
        if (!start) return
        pane.canvas.setPointerCapture(event.pointerId)
        pane.pointer = {
          kind: 'measurement',
          id: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          start,
          current: start,
          distance: 0,
        }
        updateMeasurements(pane)
        return
      }
      pane.canvas.setPointerCapture(event.pointerId)
      pane.pointer = {
        kind: 'navigation',
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        distance: 0,
      }
    })
    pane.canvas.addEventListener('pointermove', (event) => {
      const pointer = pane.pointer
      if (!pointer || pointer.id !== event.pointerId || !pane.slide) return
      if (pointer.kind === 'measurement') {
        pointer.distance = Math.max(
          pointer.distance,
          Math.hypot(
            event.clientX - pointer.startClientX,
            event.clientY - pointer.startClientY,
          ),
        )
        const current = slidePointForEvent(pane, event, true)
        if (current) pointer.current = current
        updateMeasurements(pane)
        return
      }
      const dx = event.clientX - pointer.lastX
      const dy = event.clientY - pointer.lastY
      pointer.distance = Math.max(
        pointer.distance,
        Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY),
      )
      if (dx || dy) {
        pane.sliceReads.cancel()
        if (state.kind === 'ready') state.tileReads.deferStarts(75, 200, syncPendingViews)
      }
      pane.slide.panByScreenDelta(dx, dy, screenFor(pane.canvas))
      pointer.lastX = event.clientX
      pointer.lastY = event.clientY
      requestDraw(pane)
    })
    const endPointer = (event: PointerEvent): void => {
      const pointer = pane.pointer
      pane.pointer = null
      if (
        !pointer ||
        pointer.id !== event.pointerId ||
        !pane.slide ||
        state.kind !== 'ready'
      ) return
      if (pointer.kind === 'measurement') {
        updateMeasurements(pane)
        if (pointer.distance <= 4) return
        const geometry = measurementGeometryFor(pane)
        if (!geometry) return
        const measurement = measurementFromSlidePoints(
          pointer.start,
          pointer.current,
          geometry,
        )
        events.onMeasurementCreate({
          ...measurement,
          plane: pane.definition.plane,
          slicePosition: state.crosshair[pane.definition.normalAxis],
        })
        return
      }
      if (pointer.distance > 0) state.tileReads.resumeStarts()
      if (pointer.distance > 4) return
      const point = slidePointForEvent(pane, event, true)
      if (!point) return
      const crosshair: [number, number, number] = [
        state.crosshair[0],
        state.crosshair[1],
        state.crosshair[2],
      ]
      crosshair[pane.definition.uAxis] = clampFraction(
        point.x / pane.slide.manifest.width,
      )
      crosshair[pane.definition.vAxis] = clampFraction(
        point.y / pane.slide.manifest.height,
      )
      events.onCrosshairChange(crosshair, pane.definition.plane)
    }
    pane.canvas.addEventListener('pointerup', endPointer)
    pane.canvas.addEventListener('pointercancel', (event) => {
      if (pane.pointer?.id === event.pointerId) {
        if (pane.pointer.kind === 'navigation' && state.kind === 'ready') state.tileReads.resumeStarts()
        pane.pointer = null
        updateMeasurements(pane)
      }
    })
    pane.canvas.addEventListener('contextmenu', (event) => {
      if (
        !pane.slide ||
        state.kind !== 'ready' ||
        event.shiftKey ||
        state.measurements.length === 0
      ) return
      const point = slidePointForEvent(pane, event, false)
      const geometry = measurementGeometryFor(pane)
      if (!point || !geometry) return
      const index = measurementIndexAtSlidePoint(
        state.measurements,
        geometry,
        point,
        12 / pane.slide.viewport.scale,
      )
      if (index < 0) return
      event.preventDefault()
      setActivePane(pane)
      events.onMeasurementRemove(index)
    })
    pane.canvas.addEventListener('wheel', (event) => {
      if (!pane.slide || !event.deltaY) return
      event.preventDefault()
      setActivePane(pane)
      const rect = pane.canvas.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      const scale = pane.slide.viewport.scale
      pane.slide.zoomBy(
        Math.exp(-event.deltaY * 0.002),
        x,
        y,
        screenFor(pane.canvas),
      )
      if (pane.slide.viewport.scale === scale) return
      // Keep rendering cached imagery at every pointer position. Give NVSlide
      // a chance to cancel intermediate zoom levels before starting new I/O.
      pane.sliceReads.cancel()
      if (state.kind === 'ready') state.tileReads.deferStarts(110, 500, syncPendingViews)
      requestDraw(pane, event.deltaY < 0 ? { x, y } : undefined)
    }, { passive: false })
    pane.canvas.addEventListener('dblclick', () => {
      if (
        !pane.slide ||
        state.kind !== 'ready' ||
        state.interactionMode === 'measurement'
      ) return
      setActivePane(pane)
      const screen = screenFor(pane.canvas)
      pane.slide.fitToScreen(screen)
      centerPaneOnCrosshair(pane, state.crosshair)
      pane.slide.clampViewport(screen)
      requestDraw(pane)
    })
  }

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const pane = panes.find((candidate) => candidate.element === entry.target)
      if (pane) requestDraw(pane)
    }
  })
  for (const pane of panes) resizeObserver.observe(pane.element)

  return {
    update,
    activePaneView,
    navigationSnapshot,
    dispose: () => {
      if (disposed) return
      disposed = true
      resizeObserver.disconnect()
      for (const pane of panes) disposePane(pane, true, true)
      root.hidden = true
      root.setAttribute('aria-hidden', 'true')
    },
  }
}
