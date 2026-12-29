import { registerAppAutomation, createNiivueAdapter, type OperationContext } from '@neurodesk/webapp-components/automation'
import NiiVue, {
  type ChunkedVolumeFetch,
  type ChunkPlan,
  chunkVolumeGrid,
  createStreamingNVImage,
  DRAG_MODE,
  mmToSlice2D,
  type NVChunkedVolume,
  type NVImage,
  SLICE_TYPE,
  slice2DToMM,
  type VectorAnnotation,
  type VolumeChunkSource,
} from '@niivue/niivue'
import { naturalOrder, registerEmLoaders, stackSlices } from '@niivue/nv-ext-em'
import {
  budgetPlanSpec,
  cinematicRenderSupport,
  DEFAULT_BUDGET_PLAN_ID,
  DEFAULT_RENDER_MODE_ID,
  evaluateSlicesPlanEligibility,
  isBudgetPlanPresetId,
  isCinematicRenderMode,
  isDeferredCinematicLighting,
  isRenderModeId,
  isSlicesBudgetPlan,
  resolveEffectiveBudgetPlan,
  volumeRenderModeFor,
  type BudgetPlanPresetId,
  type RenderModeId,
} from './budget_plan.ts'
import {
  isEmVolumeName,
  shouldStackEmFiles,
  volumeScaleCalibration,
} from './em_support.ts'
import {
  createExternalSlideController,
  slideKindLabel,
  type ExternalSlideController,
} from './external_slide_view.ts'
import {
  classifyRemoteUrl,
  isPrecomputedUrl,
  stripPrecomputedPrefix,
  wrapMultiscaleStore,
  type WrappedMultiscaleStore,
} from './multiformat_source.ts'
import '@neurodesk/webapp-components/styles/imaging-workspace.css'
import {
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
} from '@neurodesk/webapp-components/ui'
import examples from '../examples.json'
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace'
import { getSharedLocalMounts } from '@neurodesk/webapp-components/local-mounts'
import { createExampleAssetFetch } from './example_asset_fetch.js'
import { confinedRequest, refuseRedirect } from './confined_store.js'
import {
  type DiscoveredLocalZarrGroup,
  DirectoryHandleZarrStore,
  FileListZarrStore,
  LOCAL_STORE_PREFIX,
  discoverFileListOmezarrGroups,
  discoverLocalOmezarrGroups,
  isLocalStoreUrl,
} from './local_zarr_store.ts'
import * as zarr from 'zarrita'
import './styles.css'
import {
  prototypeStreamingFovBoundsFromScreenSlices,
  type PrototypeFovBounds,
} from './adaptive_streaming_fov_prototype.ts'
import { AbortableTaskPool } from './abortable_task_pool'
import { readRegion } from './region_reads'
import { getBackendFromUrl } from './backend'
import { hostingCatalog, initialSource, type OmezarrSourceId } from './catalog'
import {
  nextbrainGroupForSubject,
  nextbrainGroups,
  nextbrainSubjectForStoreUrl,
  nextbrainSubjects,
  nextbrainSubjectsInGroup,
  nextbrainViewerLayers,
} from './nextbrain_catalog'
import {
  detectOmezarrColorModel,
  labelIdsToRgba,
  parseImageLabelLut,
  rgbPlanesToLuminance,
  rgbPlanesToRgb24,
  rgbPlanesToRgba,
  type ColorModel,
  type ImageLabelMetadata,
  type LabelColorTable,
  type OmeroMetadata,
} from './rgb_omezarr'
import type { RgbaPlaneChunkSource } from './volume_plane_source'
import { encodeCompactShareState } from './compact_share_state.ts'
import type { InitialShare } from './initial_share.ts'
import { startupMetadata, takeDandiRevision, takeInitialShare } from './startup.ts'
import { PlaneCache } from './plane_cache.ts'
import { canValidate } from './opening_revision.ts'
import {
  DEFAULT_LAYOUT_ID,
  LAYOUT_PRESET,
  LAYOUT_IDS,
  viewerLayoutConfig,
} from './viewer_layout'
import {
  mountNvSlideView,
  type Fraction3,
  type NvSlideMeasurementCreation,
  type NvSlidePaneView,
  type NvSlideViewHandle,
  type NvSlideViewState,
} from './nvslide_view.ts'
import {
  formatMeasuredDistance,
  pickMeasurementAnnotationOnTiles,
} from './nvslide_measurement.ts'
import {
  buildDandiZarrAssetHierarchy,
  isDandiZarrStore,
  searchDandiZarrAssets,
  type DandiZarrAssetGroup,
  type DandiZarrAsset,
} from './dandi_archive'
import { dandiChunkFetch } from './dandi_chunk_fetch.ts'
import {
  IntensityWindowEstimator,
  isGenericDtypeWindow,
  resolveIntensityWindow,
} from './intensity_window'
import {
  DecodedChunkCache,
  withDecodedChunkCaching,
} from './decoded_chunk_cache'
import { anchoredSlicePan, pointOnSlicePlane } from './cursor_zoom'
import {
  niftiDatatype,
  type Shape3,
} from './logical_volume'
import {
  createNiftiHeader,
  formatApproxBytes,
  geometryForWorldBounds,
  niftiFileBytes,
  niftiImageBytes,
  niftiVersionForShape,
  worldBoundsForGeometry,
  type ExportGridLevel,
  type NiftiExportGeometry,
} from './nifti_export'
import {
  streamNiftiTiles,
  type NiftiStreamProgress,
} from './nifti_stream'
import { LatestTaskQueue } from './latest_task_queue'
import {
  axesFromMultiscale,
  buildZarrRegionSelection,
  bytesFromZarrView,
  dimensionNamesFromArray,
  formatOmezarrLoadError,
  formatUnsupportedTransformNotice,
  hasScaleTransform,
  preferredCoordinateSystemName,
  resolveOmezarrAxisLayout,
  resolvePyramidLevelSpacings,
  spatialDimensions,
  type NgffCoordinateSystem,
  type OmezarrAxisLayout,
  type RawNgffAxis,
} from './omezarr_layout.ts'
import {
  inspectSpatialTransformMm,
  layoutTranslatedBlocks,
  mosaicTileShape,
  selectCoordinateTransforms,
  translatedMosaicId,
  type CoordinateTransform,
  type MosaicBlockLayout,
  type SpatialTransformInspection,
} from './mosaic_layout'
import { createMosaicChunkedVolumeSource } from './mosaic_chunked_source.ts'
import {
  planeViewportExportGeometry,
  type VolumePlane,
} from './volume_plane_source.ts'
import {
  compositeMosaicBlocks,
  mosaicSamplingWindow,
  type FetchedMosaicBlock,
} from './mosaic_composite'
import {
  absoluteCropOrigin,
  fovCropGeometry,
  renderCropGrid,
} from './render_crop'
import {
  readShareState,
  writeShareState,
  type ShareableViewState,
} from './share_state'
import {
  addStainLayer,
  serializeStainLayers,
  snapshotStainLayers,
  switchStainLayersAtomically,
  updateStainLayer,
  type StainLayer,
  type StainLayerSnapshot,
} from './stain_layers'
import {
  refocusLoadedStainVolumes,
} from './stain_rebuild'
import {
  axialSliceFraction,
  axialSliceIndex,
  crosshairAppearanceForSpacing,
  clampViewerZoom,
  detailLevelForZoom,
  fineLodRadiusForShape,
  lodDeliveryDisplay,
  lodFocusTracksInteraction,
  loadingTileCount,
  rangeBoundsForWindow,
  updateAdaptiveLodDetail,
  visibleFovBounds,
  wheelZoomValue,
  windowFromLevelWidth,
  windowLevelWidth,
  zoomForDetailLevel,
  zoomLevelControlDisplay,
} from './viewer_controls'
import { ZarrReadSession } from './zarr_read_session'
import { withDecoderPreload } from './decoder_preload.ts'
import {
  ConcurrentRangeStore,
  withInflightReadDeduplication,
  withOptionalConsolidatedMetadata,
} from './zarr_store'

mountImagingWorkspace({
  root: '#app',
  controls: '#controls',
  viewer: '#viewer',
  status: '#status',
  title: 'ZARRo',
  subtitle: 'Cloud-native multiscale imaging',
  mark: 'Z',
})

const BACKEND = getBackendFromUrl()
const MANIFEST_URL = assetUrl('range-poc/synthetic-volume.json')
const DEFAULT_RESIDENCY_BYTES = 512 * 1024 * 1024
const DEFAULT_DETAIL_BUDGET_GIB = 8
// NiiVue's planner accounts for eight bytes per voxel regardless of source
// dtype. ZARRo supports one- and two-byte data, so this corrects that estimate
// while the stream manager still enforces DEFAULT_RESIDENCY_BYTES at runtime.
const STREAMING_CHUNK_EDGE = 256
const STREAMING_CHUNK_HALO: Shape3 = [3, 3, 3]
const ZARR_BYTE_CACHE_BYTES = 512 * 1024 * 1024
const DECODED_CHUNK_CACHE_BYTES = 256 * 1024 * 1024
const ZARR_REGION_CONCURRENCY = 6
const LOD_DEBOUNCE_MS = 180
// Match NiiVue's renderer-side ceiling. GPU residency remains independently
// bounded by DEFAULT_RESIDENCY_BYTES, so this only permits a larger plan.
const ADAPTIVE_MAX_BRICKS = 1024
const ADAPTIVE_CELL_EDGE = 128
// Keep the finest data local to the viewport focus. NiiVue's automatic radius
// is based on the full 3D diagonal, which overestimates the visible footprint
// for long, thin microscopy volumes and exhausts the brick budget before L2/L1.
const ADAPTIVE_FINE_RADIUS = ADAPTIVE_CELL_EDGE / 2
const MAX_IN_MEMORY_NIFTI_BYTES = 256 * 1024 * 1024
const AUTO_WINDOW_CHUNK_LIMIT = 8
type SourceKind = 'synthetic' | 'omezarr'
type SupportedDtype = 'uint8' | 'uint16'
type ZarrFetchArray = zarr.Array<zarr.DataType, zarr.AsyncReadable>

interface OmezarrProfile {
  id: string
  name: string
  storeUrl: () => string
  defaultLevel: number
  defaultWindow: DisplayWindow
  transportLabel: string
  preferCoarsestLevel?: boolean
}

interface RangeManifest {
  id: string
  name: string
  shape: Shape3
  spacing: Shape3
  dtype: 'uint8'
  chunkGrid: Shape3
  chunkShape: Shape3
  chunkBytes: number
  chunkCount: number
  byteLength: number
  dataUrl: string
  order: string
}

interface NgffDataset {
  path: string
  coordinateTransformations?: CoordinateTransform[]
}

interface NgffMultiscale {
  datasets?: NgffDataset[]
  axes?: RawNgffAxis[]
  coordinateSystems?: NgffCoordinateSystem[]
  coordinateTransformations?: CoordinateTransform[]
}

interface OmezarrRootAttributes {
  multiscales?: NgffMultiscale[]
  omero?: OmeroMetadata
  'image-label'?: ImageLabelMetadata
  ome?: {
    multiscales?: NgffMultiscale[]
    omero?: OmeroMetadata
    'image-label'?: ImageLabelMetadata
  }
  nextbrain?: {
    intensity_quantization?: {
      slope?: number
      intercept?: number
    }
  }
}

interface DisplayWindow {
  min: number
  max: number
}

interface StreamedVolumeLoadOptions {
  initialWindow?: DisplayWindow
  opacity?: number
}

interface LoadedSourceBase {
  planeCache?: PlaneCache
  kind: SourceKind | 'omezarr-mosaic'
  id: string
  name: string
  shape: Shape3
  spacing: Shape3
  crosshairSpacing: Shape3
  dtype: SupportedDtype
  colorModel: ColorModel
  intensityScale?: { slope: number; intercept: number }
  datatypeCode: number
  numBitsPerVoxel: number
  defaultWindow: DisplayWindow
  chunkGrid: Shape3
  chunkShape: Shape3
  chunkCount: number
  sourceUrl: string
  transportLabel: string
}

interface RangeSource extends LoadedSourceBase {
  kind: 'synthetic'
  dataUrl: string
  chunkBytes: number
}

interface OmezarrSource extends LoadedSourceBase {
  kind: 'omezarr'
  baseLevel: number
  levels: OmezarrLevel[]
  decodedCache: DecodedChunkCache
  labelLut?: LabelColorTable
  transformNotice?: string
}

interface OmezarrLevel {
  level: number
  path: string
  axes: OmezarrAxisLayout
  nativeAxial: boolean
  array: ZarrFetchArray
  shape: Shape3
  spacing: Shape3
  translation: Shape3
  chunkGrid: Shape3
  chunkShape: Shape3
}

interface OmezarrMosaicBlock extends MosaicBlockLayout {
  source: OmezarrSource
  level: OmezarrLevel
}

interface OmezarrMosaicLevel {
  level: number
  shape: Shape3
  spacing: Shape3
  worldOrigin: Shape3
  blocks: OmezarrMosaicBlock[]
}

interface OmezarrMosaicSource extends LoadedSourceBase {
  kind: 'omezarr-mosaic'
  baseLevel: number
  worldOrigin: Shape3
  levels: OmezarrMosaicLevel[]
  decodedCache: DecodedChunkCache
  transformNotice?: string
}

type LoadedSource = RangeSource | OmezarrSource | OmezarrMosaicSource

interface RangeStats {
  requested: Set<string>
  completed: Set<string>
  wireBytes: number
  decodedBytes: number
  rangeHits: number
  chunkObjectHits: number
  metadataHits: number
  cacheHits: number
  cacheBytes: number
  fullFileFallbacks: number
  failures: number
  activeReads: number
  lastRequests: string[]
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

class ByteLruCache implements zarr.ByteCache {
  private readonly entries = new Map<
    string,
    { value: Uint8Array | undefined; bytes: number }
  >()
  private totalBytes = 0

  constructor(private readonly maxBytes: number) {}

  has(key: string): boolean {
    const hit = this.entries.has(key)
    if (hit) stats.cacheHits++
    return hit
  }

  get(key: string): Uint8Array | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: Uint8Array | undefined): void {
    const existing = this.entries.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.entries.delete(key)
    }
    const bytes = value?.byteLength ?? 0
    this.entries.set(key, { value, bytes })
    this.totalBytes += bytes
    this.evict()
    stats.cacheBytes = this.totalBytes
  }

  private evict(): void {
    while (this.totalBytes > this.maxBytes && this.entries.size > 1) {
      const firstKey = this.entries.keys().next().value
      if (typeof firstKey !== 'string') return
      const first = this.entries.get(firstKey)
      if (!first) return
      this.entries.delete(firstKey)
      this.totalBytes -= first.bytes
    }
  }
}

function el<T extends Element>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing #${id}`)
  return node as unknown as T
}

const els = {
  source: el<HTMLSelectElement>('source'),
  activeLevel: el<HTMLOutputElement>('activeLevel'),
  layout: el<HTMLSelectElement>('layout'),
  zoom: el<HTMLInputElement>('zoom'),
  zoomValue: el<HTMLOutputElement>('zoomValue'),
  applyZoom: el<HTMLButtonElement>('applyZoom'),
  zarrLevel: el<HTMLSelectElement>('zarrLevel'),
  scrollZoomSpeed: el<HTMLInputElement>('scrollZoomSpeed'),
  scrollZoomSpeedValue: el<HTMLOutputElement>('scrollZoomSpeedValue'),
  budgetPlan: el<HTMLSelectElement>('budgetPlan'),
  detailBudget: el<HTMLInputElement>('detailBudget'),
  detailBudgetValue: el<HTMLOutputElement>('detailBudgetValue'),
  pan: [
    el<HTMLInputElement>('panX'),
    el<HTMLInputElement>('panY'),
    el<HTMLInputElement>('panZ'),
  ],
  panValue: [
    el<HTMLOutputElement>('panXValue'),
    el<HTMLOutputElement>('panYValue'),
    el<HTMLOutputElement>('panZValue'),
  ],
  axialSlice: el<HTMLInputElement>('axialSlice'),
  axialSliceValue: el<HTMLOutputElement>('axialSliceValue'),
  colormap: el<HTMLSelectElement>('colormap'),
  renderMode: el<HTMLSelectElement>('renderMode'),
  autoContrast: el<HTMLButtonElement>('autoContrast'),
  windowLevel: el<HTMLInputElement>('windowLevel'),
  windowLevelValue: el<HTMLOutputElement>('windowLevelValue'),
  windowWidth: el<HTMLInputElement>('windowWidth'),
  windowWidthValue: el<HTMLOutputElement>('windowWidthValue'),
  windowMin: el<HTMLInputElement>('windowMin'),
  windowMax: el<HTMLInputElement>('windowMax'),
  windowRangeTrack: el<HTMLDivElement>('windowRangeTrack'),
  windowRangeValue: el<HTMLOutputElement>('windowRangeValue'),
  interactionTool: el<HTMLButtonElement>('interactionTool'),
  showScaleBar: el<HTMLInputElement>('showScaleBar'),
  clearMeasurements: el<HTMLButtonElement>('clearMeasurements'),
  measurementStatus: el<HTMLOutputElement>('measurementStatus'),
  zarrUrl: el<HTMLInputElement>('zarrUrl'),
  customStainName: el<HTMLInputElement>('customStainName'),
  removeZarrUrl: el<HTMLButtonElement>('removeZarrUrl'),
  zarrUrls: el<HTMLDivElement>('zarrUrls'),
  addZarrUrl: el<HTMLButtonElement>('addZarrUrl'),
  newCustomLayer: el<HTMLButtonElement>('newCustomLayer'),
  dandiArchiveControl: el<HTMLDivElement>('dandiArchiveControl'),
  nextbrainControl: el<HTMLDivElement>('nextbrainControl'),
  nextbrainCollection: el<HTMLSelectElement>('nextbrainCollection'),
  nextbrainSubject: el<HTMLSelectElement>('nextbrainSubject'),
  localZarrControl: el<HTMLDivElement>('localZarrControl'),
  localMountSelect: el<HTMLSelectElement>('localMountSelect'),
  pickLocalZarr: el<HTMLButtonElement>('pickLocalZarr'),
  scanLocalZarr: el<HTMLButtonElement>('scanLocalZarr'),
  localStoreSelect: el<HTMLSelectElement>('localStoreSelect'),
  localFilesControl: el<HTMLDivElement>('localFilesControl'),
  localImageFiles: el<HTMLInputElement>('localImageFiles'),
  emStackOptions: el<HTMLDivElement>('emStackOptions'),
  emStackSpacingX: el<HTMLInputElement>('emStackSpacingX'),
  emStackSpacingY: el<HTMLInputElement>('emStackSpacingY'),
  emStackSpacingZ: el<HTMLInputElement>('emStackSpacingZ'),
  emStackReverse: el<HTMLInputElement>('emStackReverse'),
  externalSlideControl: el<HTMLDivElement>('externalSlideControl'),
  externalSlideSelect: el<HTMLSelectElement>('externalSlideSelect'),
  zarrUrlControl: el<HTMLDivElement>('zarrUrlControl'),
  dandisetId: el<HTMLInputElement>('dandisetId'),
  dandiVersion: el<HTMLInputElement>('dandiVersion'),
  dandiQuery: el<HTMLInputElement>('dandiQuery'),
  searchDandi: el<HTMLButtonElement>('searchDandi'),
  dandiResults: el<HTMLDivElement>('dandiResults'),
  clearDandiSelection: el<HTMLButtonElement>('clearDandiSelection'),
  dandiSelectedStores: el<HTMLDivElement>('dandiSelectedStores'),
  stainLayersControl: el<HTMLDivElement>('stainLayersControl'),
  stainLayers: el<HTMLDivElement>('stainLayers'),
  showCrosshair: el<HTMLInputElement>('showCrosshair'),
  showStats: el<HTMLInputElement>('showStats'),
  reload: el<HTMLButtonElement>('reload'),
  downloadNifti: el<HTMLButtonElement>('downloadNifti'),
  niftiLevel: el<HTMLSelectElement>('niftiLevel'),
  niftiEstimate: el<HTMLOutputElement>('niftiEstimate'),
  createShareLink: el<HTMLButtonElement>('createShareLink'),
  shareLink: el<HTMLInputElement>('shareLink'),
  canvas: el<HTMLCanvasElement>('nv-canvas'),
  externalSlideCanvas: el<HTMLCanvasElement>('externalSlideCanvas'),
  nvslideView: el<HTMLElement>('nvslideView'),
  viewer: el<HTMLElement>('viewer'),
  hud: el<HTMLDivElement>('hud'),
  chunkStrip: el<HTMLDivElement>('chunkStrip'),
  emptyState: el<HTMLParagraphElement>('emptyState'),
  status: el<HTMLElement>('status'),
  statusText: el<HTMLSpanElement>('statusText'),
  elapsed: el<HTMLSpanElement>('elapsed'),
  progress: el<HTMLProgressElement>('progress'),
  cancelButton: el<HTMLButtonElement>('cancelButton'),
  crosshairOverlay: el<SVGSVGElement>('crosshairOverlay'),
  crosshairOutline: el<SVGPathElement>('crosshairOutline'),
  crosshairLines: el<SVGPathElement>('crosshairLines'),
  scaleIndicators: el<HTMLDivElement>('scaleIndicators'),
  visibleLevel: el<HTMLOutputElement>('visibleLevel'),
}

bindInfoTooltips(document)

// Technical log below the viewer, collapsed until an error opens it.
const technicalLog = createConsole({ id: 'technicalLog' })
els.viewer.append(technicalLog)

interface StatusOptions {
  error?: boolean
  /** A fraction marks a running task; null marks one without a known size. */
  progress?: number | null
  /** Shows the footer cancel button while the task runs. */
  onCancel?: () => void
  /** Tile streaming updates never replace a foreground task or reach the log. */
  background?: boolean
}

let statusBusy = false
let statusBackground = false
let statusStartedAt = 0
let statusTimer = 0
let statusCancel: (() => void) | null = null
let settledStatus = { message: els.statusText.textContent ?? '', error: false }

function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function renderElapsed(): void {
  els.elapsed.textContent = formatElapsed(performance.now() - statusStartedAt)
}

/** The one place user-facing progress, results and errors are reported. */
function status(message: string, options: StatusOptions = {}): void {
  const running = options.progress !== undefined
  if (options.background && statusBusy && !statusBackground) return
  els.statusText.textContent = message
  els.statusText.classList.toggle('error', Boolean(options.error))
  if (running) {
    if (!statusBusy) {
      statusStartedAt = performance.now()
      window.clearInterval(statusTimer)
      statusTimer = window.setInterval(renderElapsed, 1000)
      renderElapsed()
    }
    statusBusy = true
    statusBackground = Boolean(options.background)
    if (options.progress === null) els.progress.removeAttribute('value')
    else els.progress.value = Math.max(0, Math.min(1, options.progress ?? 0))
    if (options.onCancel) statusCancel = options.onCancel
  } else {
    if (statusBusy) renderElapsed()
    window.clearInterval(statusTimer)
    statusTimer = 0
    els.progress.value = statusBusy && !options.error ? 1 : 0
    statusBusy = false
    statusBackground = false
    statusCancel = null
    if (!options.background) settledStatus = { message, error: Boolean(options.error) }
  }
  els.cancelButton.hidden = !statusCancel
  if (!options.background && !(running && options.progress !== null)) {
    technicalLog.log(message, options.error ? 'error' : 'info')
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function reportViewerActionError(error: unknown): void {
  status(errorText(error), { error: true })
}

function emptySourceMessage(): string {
  if (els.source.value === 'dandi') {
    return 'Search DANDI and select an OME-Zarr asset, then press Load volume'
  }
  if (els.source.value === 'nextbrain') {
    return 'Choose a NextBrain hemisphere, then press Load volume'
  }
  if (els.source.value === 'local') {
    return 'Mount or scan a local OME-Zarr folder, then press Load volume'
  }
  if (els.source.value === 'files') {
    return 'Choose EM, TIFF/SVS, DICOM-WSI, or FITS files to open'
  }
  return 'Add an OME-Zarr store URL, then press Load volume'
}

function showEmptyState(message: string): void {
  els.emptyState.textContent = message
  els.emptyState.hidden = false
  status(message)
}

els.cancelButton.addEventListener('click', () => statusCancel?.())

let nv: NiiVue | null = null
let activeSource: LoadedSource | null = null
let activeReadSession: ZarrReadSession | null = null
let activeChunkSource: RgbaPlaneChunkSource | null = null
let chunkPlan: ChunkPlan | null = null
let chunkedVolume: NVChunkedVolume | null = null
let nvSlideProxyVolume: NVImage | null = null
let nvSlideView: NvSlideViewHandle | null = null
let externalSlideController: ExternalSlideController | null = null
let externalSlideActive = false
let activeExternalSlideSource: { input: string | File[]; label: string } | null = null
let activeEmVolumeName: string | null = null
let activeEmVolumeSource: { input: string | File | File[]; label: string } | null = null
let pendingLocalFiles: File[] = []
let wantedBudgetPlan: BudgetPlanPresetId = DEFAULT_BUDGET_PLAN_ID
let effectiveBudgetPlan: BudgetPlanPresetId = DEFAULT_BUDGET_PLAN_ID
let wantedRenderMode: RenderModeId = DEFAULT_RENDER_MODE_ID
let stats: RangeStats = freshStats()
let pollHandle = 0
let displayedLoadingTiles = -1
let displayedCrosshairPath = ''
let shouldInitializeCustomSource = true
let stainLayers: StainLayer[] = []
let activeStainLayerId: string | null = null
let committedNextbrainSubject: string | null = null
let sceneEpoch = 0
let sceneAbortController = new AbortController()
let nonStainLoadController: AbortController | null = null
type NonStainSceneSnapshot =
  | { kind: 'em'; input: string | File | File[]; label: string }
  | { kind: 'slide'; input: string | File[]; label: string }
  | { kind: 'omezarr'; storeUrls: string[]; name: string }
interface ExampleRollbackContext {
  snapshot: StainLayerSnapshot
  agentRoots: Map<string, string>
  ui: {
    source: string
    customName: string
    customUrls: string[]
  }
  hadPriorLoadedScene: boolean
  nonStainScene: NonStainSceneSnapshot | null
}
let activeExampleRollback: ExampleRollbackContext | null = null
let activeExampleSwitches = 0
let exampleControlEditRevision = 0
let exampleSceneTakeoverRevision = 0
let cancelActiveExample: (() => void) | null = null
let requestedBaseLevel: number | null = null
let fixedZarrLevel: number | null = null
let focusFraction: Shape3 = [0.5, 0.5, 0.5]
let lastPanForFocus: Shape3 = [0, 0, 0]
let lastAdaptiveRequestKey: string | null = null
let suppressAdaptiveEvents = false
let stainLayerSceneMutationDepth = 0
let deferredAdaptiveLod = false
let deferredAdaptiveFocusMoved = false
let adaptiveLodRunning = false
let adaptiveLodRequested = false
let multiStainDetailChangeRequested = false
let streamedVolumeRevision = 0
let downloadInProgress = false
let activeNiftiExportController: AbortController | null = null
let niftiProgressStartedAt = 0
let niftiProgressLastRenderedAt = 0
let renderCropGeometry: ExportGeometry | null = null
let sliceViewBeforeRender: ViewState | null = null
let windowUpdateHandle = 0
let pendingZoomLevel: number | null = null
let dandiSearchController: AbortController | null = null
const dandiAssetByStoreUrl = new Map<string, DandiZarrAsset>()
const dandiGroupByAddButton = new WeakMap<HTMLButtonElement, DandiZarrAssetGroup>()
// NiiVue renderer mutations must complete once started: aborting a reload can
// leave queued GPU bricks detached from their cancelled read session.
const reloadQueue = new LatestTaskQueue(false)
const stainLayerDisplayQueue = new LatestTaskQueue(false)
let initialSharedView: ViewState | null = null
let initialSharedSettings: ShareableViewState | null = null
let manualWindowRevision = 0
let windowCommits = 0
let autoWindowSession: AutoWindowSession | null = null
const autoContrastStates = new WeakMap<
  OmezarrSource | OmezarrMosaicSource,
  AutoContrastState
>()

interface StainLayerRuntime {
  layerId: string
  source: OmezarrSource | OmezarrMosaicSource
  readSession: ZarrReadSession
  chunkedVolume: NVChunkedVolume | null
  proxyVolume: NVImage | null
  chunkSource: RgbaPlaneChunkSource
  detailLevel: number
  lastAdaptiveRequestKey: string | null
  colormap: string
}

const stainLayerRuntimes = new Map<string, StainLayerRuntime>()
const stainLayerRuntimeLoads = new Map<
  string,
  Promise<StainLayerRuntime | null>
>()

interface AutoContrastState {
  source: OmezarrSource | OmezarrMosaicSource
  estimator: IntensityWindowEstimator
  window: DisplayWindow | null
  automatic: boolean
}

interface AutoWindowSession {
  source: OmezarrSource | OmezarrMosaicSource
  manualRevision: number
  observedChunks: number
  lastMaximum: number | null
}

interface ViewState {
  azimuth: number
  elevation: number
  scale: number
  crosshair: Shape3
  pan2D: [number, number, number, number]
  renderPan: [number, number]
}

interface CameraView {
  azimuth: number
  elevation: number
  scaleMultiplier: number
  crosshairPos: ArrayLike<number>
  pan2Dxyzmm: ArrayLike<number>
  renderPan: ArrayLike<number>
}

function defaultShareState(): ShareableViewState {
  return {
    layout: DEFAULT_LAYOUT_ID,
    azimuth: 110,
    elevation: 15,
    scale: 1,
    crosshair: [0.5, 0.5, 0.5],
    pan2D: [0, 0, 0, 1],
    renderPan: [0, 0],
    colormap: els.colormap.value,
    windowLevel: Number(els.windowLevel.value),
    windowWidth: Number(els.windowWidth.value),
    scrollZoomSpeed: Number(els.scrollZoomSpeed.value),
    detailBudgetGiB: Number(els.detailBudget.value),
    showCrosshair: els.showCrosshair.checked,
    showScaleBar: els.showScaleBar.checked,
    showStats: els.showStats.checked,
    nvSlideNavigation: null,
    budgetPlan: isBudgetPlanPresetId(els.budgetPlan.value)
      ? els.budgetPlan.value
      : DEFAULT_BUDGET_PLAN_ID,
    renderMode: isRenderModeId(els.renderMode.value)
      ? els.renderMode.value
      : DEFAULT_RENDER_MODE_ID,
  }
}

function applySharedControlSettings(
  settings: ShareableViewState,
  applyWindow = true,
  applyToggles = true,
): void {
  if (
    [...els.layout.options].some(
      (option) => option.value === String(settings.layout),
    )
  ) {
    els.layout.value = String(settings.layout)
  }
  if (
    [...els.colormap.options].some(
      (option) => option.value === settings.colormap,
    )
  ) {
    els.colormap.value = settings.colormap
  }
  if (settings.budgetPlan && isBudgetPlanPresetId(settings.budgetPlan)) {
    wantedBudgetPlan = settings.budgetPlan
    els.budgetPlan.value = settings.budgetPlan
  }
  if (settings.renderMode && isRenderModeId(settings.renderMode)) {
    wantedRenderMode = settings.renderMode
    els.renderMode.value = settings.renderMode
  }
  if (applyWindow) {
    els.windowLevel.value = String(settings.windowLevel)
    els.windowWidth.value = String(Math.max(1, settings.windowWidth))
  }
  els.scrollZoomSpeed.value = String(settings.scrollZoomSpeed)
  els.detailBudget.value = String(settings.detailBudgetGiB)
  if (applyToggles) {
    els.showCrosshair.checked = settings.showCrosshair
    els.showScaleBar.checked = settings.showScaleBar
    els.showStats.checked = settings.showStats
  }
  syncWindowControlValues()
  syncScrollZoomSpeed()
  syncDetailBudget()
}

function viewFromShareState(settings: ShareableViewState): ViewState {
  return {
    azimuth: settings.azimuth,
    elevation: settings.elevation,
    scale: settings.scale,
    crosshair: settings.crosshair,
    pan2D: settings.pan2D,
    renderPan: settings.renderPan,
  }
}

function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL || '/'
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  return `${normalizedBase}${path.replace(/^\//, '')}`
}

function freshStats(): RangeStats {
  return {
    requested: new Set<string>(),
    completed: new Set<string>(),
    wireBytes: 0,
    decodedBytes: 0,
    rangeHits: 0,
    chunkObjectHits: 0,
    metadataHits: 0,
    cacheHits: 0,
    cacheBytes: 0,
    fullFileFallbacks: 0,
    failures: 0,
    activeReads: 0,
    lastRequests: [],
  }
}

function relativeUrl(baseUrl: string, relative: string): string {
  return new URL(relative, new URL(baseUrl, window.location.href)).toString()
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
  if (bytes < 1024 * 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`
}

interface ExportGeometry {
  shape: Shape3
  spacing: Shape3
  origin: Shape3
  level: OmezarrLevel | null
  levelIndex: number | null
  worldOrigin: Shape3
}

function activeExportLevel(
  source: OmezarrSource,
  plan: ChunkPlan | null = currentPlan(),
): OmezarrLevel {
  const cropLevel =
    renderCropGeometry && plan === chunkPlan
      ? renderCropGeometry.level?.level
      : undefined
  const activeLevel = plan
    ? Math.min(
        ...plan.chunks.map((chunk) => cropLevel ?? chunk.sourceLevel ?? 0),
      )
    : source.baseLevel
  const level = source.levels[activeLevel]
  if (!level) throw new Error(`OME-Zarr level ${activeLevel} is unavailable`)
  return level
}

function currentFovGeometry(source: OmezarrSource): ExportGeometry {
  const level = activeExportLevel(source)
  const crop = fovCropGeometry(level, focusFraction, viewerZoom())
  return {
    shape: crop.shape,
    spacing: crop.spacing,
    origin: crop.origin,
    level,
    levelIndex: level.level,
    worldOrigin: level.translation,
  }
}

function currentMosaicFovGeometry(source: OmezarrMosaicSource): ExportGeometry {
  const plan = currentPlan()
  const activeLevel = plan
    ? Math.min(...plan.chunks.map((chunk) => chunk.sourceLevel ?? 0))
    : source.baseLevel
  const mosaicLevel = source.levels[activeLevel]
  const level = mosaicLevel?.blocks[0]?.level
  if (!level) throw new Error('The translated mosaic has no readable blocks')
  const crop = fovCropGeometry(
    {
      level: mosaicLevel.level,
      shape: mosaicLevel.shape,
      spacing: mosaicLevel.spacing,
    },
    focusFraction,
    viewerZoom(),
  )
  return {
    shape: crop.shape,
    spacing: crop.spacing,
    origin: crop.origin,
    level,
    levelIndex: mosaicLevel.level,
    worldOrigin: mosaicLevel.worldOrigin,
  }
}

function currentNvSlideFovGeometry(
  source: OmezarrSource | OmezarrMosaicSource,
  pane: NvSlidePaneView | null = nvSlideView?.activePaneView() ?? null,
): ExportGeometry | null {
  if (!nvSlideLayoutActive() || !pane || pane.sourceId !== source.id) {
    return null
  }
  if (source.kind === 'omezarr-mosaic') {
    const mosaicLevel = source.levels[pane.sourceLevelIndex]
    const readableLevel = mosaicLevel?.blocks[0]?.level
    if (!mosaicLevel || !readableLevel) return null
    const crop = planeViewportExportGeometry({
      plane: pane.plane,
      level: {
        level: mosaicLevel.level,
        shape: mosaicLevel.shape,
        spacing: mosaicLevel.spacing,
      },
      baseShape: source.shape,
      baseNormalIndex: pane.baseNormalIndex,
      manifestWidth: pane.manifestWidth,
      manifestHeight: pane.manifestHeight,
      slideBounds: pane.slideBounds,
    })
    return {
      shape: crop.shape,
      spacing: crop.spacing,
      origin: crop.origin,
      level: readableLevel,
      levelIndex: mosaicLevel.level,
      worldOrigin: mosaicLevel.worldOrigin,
    }
  }
  const level = source.levels[pane.sourceLevelIndex]
  if (!level) return null
  const crop = planeViewportExportGeometry({
    plane: pane.plane,
    level,
    baseShape: source.shape,
    baseNormalIndex: pane.baseNormalIndex,
    manifestWidth: pane.manifestWidth,
    manifestHeight: pane.manifestHeight,
    slideBounds: pane.slideBounds,
  })
  return {
    shape: crop.shape,
    spacing: crop.spacing,
    origin: crop.origin,
    level,
    levelIndex: level.level,
    worldOrigin: level.translation,
  }
}

function sourceExportGeometry(source: LoadedSource): ExportGeometry {
  if (source.kind === 'synthetic') {
    return {
      shape: source.shape,
      spacing: source.spacing,
      origin: [0, 0, 0],
      level: null,
      levelIndex: null,
      worldOrigin: [0, 0, 0],
    }
  }
  if (source.kind === 'omezarr-mosaic') {
    return currentNvSlideFovGeometry(source) ?? currentMosaicFovGeometry(source)
  }
  return renderCropGeometry ?? currentNvSlideFovGeometry(source) ?? currentFovGeometry(source)
}

function exportGridLevel(
  source: OmezarrSource | OmezarrMosaicSource,
  levelIndex: number,
): ExportGridLevel | null {
  if (source.kind === 'omezarr-mosaic') {
    const level = source.levels[levelIndex]
    return level
      ? {
          level: level.level,
          shape: level.shape,
          spacing: level.spacing,
          worldOrigin: level.worldOrigin,
        }
      : null
  }
  const level = source.levels[levelIndex]
  return level
    ? {
        level: level.level,
        shape: level.shape,
        spacing: level.spacing,
        worldOrigin: level.translation,
      }
    : null
}

function selectedExportGeometry(source: LoadedSource): ExportGeometry {
  const current = sourceExportGeometry(source)
  if (source.kind === 'synthetic' || els.niftiLevel.value === 'current') {
    return current
  }
  const targetIndex = Number(els.niftiLevel.value)
  if (!Number.isInteger(targetIndex)) return current
  const target = exportGridLevel(source, targetIndex)
  if (!target) return current
  const currentGrid: NiftiExportGeometry = {
    level: current.levelIndex ?? 0,
    shape: current.shape,
    spacing: current.spacing,
    origin: current.origin,
    worldOrigin: current.worldOrigin,
  }
  const mapped = geometryForWorldBounds(
    worldBoundsForGeometry(currentGrid),
    target,
  )
  const readableLevel =
    source.kind === 'omezarr-mosaic'
      ? source.levels[targetIndex]?.blocks[0]?.level
      : source.levels[targetIndex]
  if (!readableLevel) return current
  return {
    shape: mapped.shape,
    spacing: mapped.spacing,
    origin: mapped.origin,
    worldOrigin: mapped.worldOrigin,
    level: readableLevel,
    levelIndex: targetIndex,
  }
}

function exportNiftiFormat(source: LoadedSource): {
  datatypeCode: number
  numBitsPerVoxel: number
} {
  if (source.colorModel === 'rgb') {
    return { datatypeCode: 128, numBitsPerVoxel: 24 }
  }
  return {
    datatypeCode: source.datatypeCode,
    numBitsPerVoxel: source.numBitsPerVoxel,
  }
}

function exportByteLength(source: LoadedSource): number {
  return geometryByteLength(source, selectedExportGeometry(source))
}

function geometryByteLength(
  source: LoadedSource,
  geometry: ExportGeometry,
): number {
  return niftiImageBytes(geometry.shape, exportNiftiFormat(source).numBitsPerVoxel)
}

function syncNiftiLevelControl(source: LoadedSource | null): void {
  const levels = pyramidLevels(source)
  const signature = levels.map(({ level }) => level).join(',')
  if (els.niftiLevel.dataset.levels !== signature) {
    const selected = els.niftiLevel.value || 'current'
    const options = [new Option('Current displayed level', 'current')]
    for (const level of levels) {
      const suffix =
        level.level === 0
          ? ' — finest'
          : level.level === levels.length - 1
            ? ' — overview'
            : ''
      options.push(
        new Option(`L${level.level}${suffix}`, String(level.level)),
      )
    }
    els.niftiLevel.replaceChildren(...options)
    els.niftiLevel.value = [...els.niftiLevel.options].some(
      ({ value }) => value === selected,
    )
      ? selected
      : 'current'
    els.niftiLevel.dataset.levels = signature
  }
  els.niftiLevel.disabled = !source || levels.length === 0 || downloadInProgress
}

function formatExportSpacing(spacing: Shape3): string {
  const useMicrometres = spacing.every((value) => value < 1)
  const scale = useMicrometres ? 1000 : 1
  const values = spacing.map((value) =>
    Number((value * scale).toPrecision(4)),
  )
  return `${values.join(' × ')} ${useMicrometres ? 'µm' : 'mm'}`
}

function formatRemainingTime(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} sec`
  if (seconds < 60 * 60) return `${Math.ceil(seconds / 60)} min`
  const hours = Math.floor(seconds / (60 * 60))
  const minutes = Math.ceil((seconds - hours * 60 * 60) / 60)
  return minutes > 0 ? `${hours} hr ${minutes} min` : `${hours} hr`
}

function showNiftiProgress(
  message: string,
  fraction: number | null,
): void {
  status(message, { progress: fraction, onCancel: cancelNiftiExport })
}

function cancelNiftiExport(): void {
  const controller = activeNiftiExportController
  if (!controller || controller.signal.aborted) return
  controller.abort()
  status('Cancelling export…', { progress: null })
  syncDownloadControl()
}

function renderNiftiStreamProgress(progress: NiftiStreamProgress): void {
  const now = performance.now()
  const isComplete = progress.completedBytes >= progress.totalBytes
  if (
    progress.phase === 'writing' &&
    !isComplete &&
    now - niftiProgressLastRenderedAt < 200
  ) {
    return
  }
  niftiProgressLastRenderedAt = now
  const fraction =
    progress.totalBytes > 0
      ? progress.completedBytes / progress.totalBytes
      : 0
  const elapsedSeconds = Math.max(
    0,
    (now - niftiProgressStartedAt) / 1000,
  )
  const bytesPerSecond =
    elapsedSeconds > 0 ? progress.completedBytes / elapsedSeconds : 0
  const remainingSeconds =
    bytesPerSecond > 0
      ? (progress.totalBytes - progress.completedBytes) / bytesPerSecond
      : null
  const phase = progress.phase === 'fetching' ? 'Fetching' : 'Writing'
  const percent = (fraction * 100).toFixed(fraction < 0.1 ? 1 : 0)
  const eta =
    remainingSeconds !== null && elapsedSeconds >= 3 && !isComplete
      ? ` · about ${formatRemainingTime(remainingSeconds)} remaining`
      : ''
  showNiftiProgress(
    `${phase} tile ${progress.tileIndex} of ${progress.totalTiles}` +
      ` · slice ${progress.sliceIndex} of ${progress.sliceCount}` +
      ` · ${percent}%` +
      ` · ${formatBytes(progress.completedBytes)} of ${formatBytes(progress.totalBytes)}` +
      eta,
    fraction,
  )
}

function syncDownloadControl(): void {
  const source = activeSource
  syncNiftiLevelControl(source)
  if (!source) {
    els.downloadNifti.disabled = true
    els.downloadNifti.textContent = 'download .nii'
    els.downloadNifti.title = 'Load a volume before downloading it'
    els.niftiEstimate.value = 'Load a volume to estimate the export.'
    delete els.niftiEstimate.dataset.level
    delete els.niftiEstimate.dataset.shape
    delete els.niftiEstimate.dataset.bytes
    return
  }
  const geometry = selectedExportGeometry(source)
  const bytes = geometryByteLength(source, geometry)
  const fileBytes = niftiFileBytes(
    geometry.shape,
    exportNiftiFormat(source).numBitsPerVoxel,
  )
  const version = niftiVersionForShape(geometry.shape)
  const levelLabel = geometry.levelIndex !== null ? ` L${geometry.levelIndex}` : ''
  const layerName = activeStainLayer()?.name ?? source.name
  els.niftiEstimate.value =
    `${layerName} · ${geometry.shape.join(' × ')} voxels · ` +
    `${formatExportSpacing(geometry.spacing)} · ${formatApproxBytes(fileBytes)} · ` +
    `NIfTI-${version}`
  els.niftiEstimate.dataset.level = String(geometry.levelIndex ?? '')
  els.niftiEstimate.dataset.shape = geometry.shape.join(',')
  els.niftiEstimate.dataset.bytes = String(fileBytes)
  els.niftiEstimate.dataset.version = String(version)
  els.downloadNifti.textContent = downloadInProgress
    ? `preparing${levelLabel}...`
    : `download FOV${levelLabel}.nii`
  els.downloadNifti.disabled = downloadInProgress
  els.downloadNifti.title =
    bytes > MAX_IN_MEMORY_NIFTI_BYTES
      ? `Stream the ${formatBytes(bytes)} FOV export to a selected file`
      : `Download the current FOV as a 3D NIfTI (${formatBytes(bytes)})`
}

function html(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function parseWindow(fallback: DisplayWindow): DisplayWindow {
  const level = Number(els.windowLevel.value)
  const width = Number(els.windowWidth.value)
  if (!Number.isFinite(level) || !Number.isFinite(width) || width <= 0) {
    return fallback
  }
  return windowFromLevelWidth(level, width)
}

function formatIntensity(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function syncWindowControlValues(): void {
  const win = windowFromLevelWidth(
    Number(els.windowLevel.value),
    Number(els.windowWidth.value),
  )
  const bounds = rangeBoundsForWindow(
    win,
    Number(els.windowMin.min) || 0,
    Number(els.windowMax.max) || 1,
  )
  els.windowMin.min = String(bounds.min)
  els.windowMax.min = String(bounds.min)
  els.windowMin.max = String(bounds.max)
  els.windowMax.max = String(bounds.max)
  els.windowLevel.min = String(bounds.min)
  els.windowLevel.max = String(bounds.max)
  const rangeMin = win.min
  const rangeMax = win.max
  const rangeSpan = bounds.max - bounds.min
  els.windowLevelValue.value = formatIntensity(Number(els.windowLevel.value))
  els.windowWidthValue.value = formatIntensity(Number(els.windowWidth.value))
  els.windowLevelValue.title = `Visible range ${win.min} to ${win.max}`
  els.windowWidthValue.title = `Visible range ${win.min} to ${win.max}`
  els.windowMin.value = String(rangeMin)
  els.windowMax.value = String(rangeMax)
  els.windowRangeValue.value = `${formatIntensity(rangeMin)}–${formatIntensity(rangeMax)}`
  els.windowRangeTrack.style.setProperty(
    '--range-start',
    `${((rangeMin - bounds.min) / rangeSpan) * 100}%`,
  )
  els.windowRangeTrack.style.setProperty(
    '--range-end',
    `${((rangeMax - bounds.min) / rangeSpan) * 100}%`,
  )
}

function setWindowControls(win: DisplayWindow, dtype: SupportedDtype): void {
  const dtypeMaximum = dtype === 'uint8' ? 255 : 65535
  const values = windowLevelWidth(win)
  const usefulMaximum = Math.min(
    dtypeMaximum,
    Math.max(dtype === 'uint8' ? 255 : 4095, values.width, win.max * 2),
  )
  const usefulMinimum = Math.min(0, win.min)
  els.windowLevel.min = String(usefulMinimum)
  els.windowLevel.max = String(usefulMaximum)
  els.windowWidth.max = String(usefulMaximum)
  els.windowMin.max = String(usefulMaximum)
  els.windowMax.max = String(usefulMaximum)
  els.windowMin.min = String(usefulMinimum)
  els.windowMax.min = String(usefulMinimum)
  els.windowLevel.value = String(values.level)
  els.windowWidth.value = String(values.width)
  syncWindowControlValues()
}

function commitAppliedWindow(
  source: LoadedSource,
  win: DisplayWindow,
): void {
  if (
    activeSource !== source ||
    source.defaultWindow.min !== win.min ||
    source.defaultWindow.max !== win.max
  ) {
    return
  }
  els.canvas.dataset.windowMin = String(win.min)
  els.canvas.dataset.windowMax = String(win.max)
  // A commit often repeats the window already displayed, so the min and max
  // alone cannot tell a caller that the redraw behind this one landed.
  windowCommits++
  els.canvas.dataset.windowCommits = String(windowCommits)
  syncNvSlideView()
}

function isDirectColorModel(model: ColorModel | undefined): boolean {
  return model === 'rgb' || model === 'label'
}

function syncDisplayControlsForSource(source: LoadedSource | null): void {
  const colorModel = source?.colorModel
  const isDirectColor = isDirectColorModel(colorModel)
  const nvSlideActive = nvSlideLayoutActive()
  els.colormap.disabled = isDirectColor || nvSlideActive
  els.colormap.title =
    colorModel === 'rgb'
      ? 'RGB volumes render in true colour.'
      : colorModel === 'label'
        ? 'Anatomical labels render with their colour table.'
        : nvSlideActive
          ? 'NVSlide currently uses grayscale windowing.'
          : ''
  els.windowLevel.disabled = isDirectColor
  els.windowWidth.disabled = isDirectColor
  els.windowMin.disabled = isDirectColor
  els.windowMax.disabled = isDirectColor
  if (isDirectColor) els.autoContrast.disabled = true
}

function prepareAutoWindow(source: LoadedSource): void {
  autoWindowSession = null
  els.autoContrast.disabled = true
  syncDisplayControlsForSource(source)
  if (source.kind === 'synthetic' || isDirectColorModel(source.colorModel)) return
  const currentWindow = parseWindow(source.defaultWindow)
  const automatic = isGenericDtypeWindow(source.dtype, currentWindow)
  const contrast: AutoContrastState = {
    source,
    estimator: new IntensityWindowEstimator(source.dtype),
    window: null,
    automatic,
  }
  autoContrastStates.set(source, contrast)
  if (!automatic) return
  autoWindowSession = {
    source,
    manualRevision: manualWindowRevision,
    observedChunks: 0,
    lastMaximum: null,
  }
}

function observeChunkForAutoWindow(
  source: OmezarrSource | OmezarrMosaicSource,
  bytes?: Uint8Array,
): void {
  if (isDirectColorModel(source.colorModel)) return
  const contrast = autoContrastStates.get(source)
  if (!contrast) return
  const estimated = bytes ? contrast.estimator.observe(bytes) : contrast.window
  if (estimated) {
    contrast.window = estimated
    if (activeSource === source) els.autoContrast.disabled = false
  }
  const session = autoWindowSession
  if (
    !session ||
    session.source !== source ||
    session.manualRevision !== manualWindowRevision
  ) {
    return
  }
  // The first few tiles give immediate feedback. Their completion order
  // differs across network and cache hits. Once all panes settle, use the
  // histogram of the entire opening view exactly once.
  if (bytes && ++session.observedChunks > AUTO_WINDOW_CHUNK_LIMIT) return
  if (
    estimated &&
    estimated.max !== session.lastMaximum &&
    activeSource === source
  ) {
    session.lastMaximum = estimated.max
    source.defaultWindow = estimated
    setWindowControls(estimated, source.dtype)
    const revision = session.manualRevision
    window.setTimeout(() => {
      if (
        !nv ||
        activeSource !== source ||
        manualWindowRevision !== revision ||
        source.defaultWindow !== estimated ||
        !hasActiveViewerVolume()
      ) {
        return
      }
      const volumeIndex = volumeIndexForSource(source)
      if (volumeIndex < 0) {
        if (nvSlideLayoutActive()) commitAppliedWindow(source, estimated)
        return
      }
      void nv
        .setVolume(volumeIndex, { calMin: estimated.min, calMax: estimated.max })
        .then(() => {
          if (manualWindowRevision !== revision || source.defaultWindow !== estimated) return
          commitAppliedWindow(source, estimated)
        })
        .catch((error: unknown) => {
          status(`Automatic contrast failed: ${errorText(error)}`, { error: true })
        })
    }, 0)
  }
  if (!bytes || (session.observedChunks >= AUTO_WINDOW_CHUNK_LIMIT &&
      (!source.planeCache || !nvSlideLayoutActive()))) {
    autoWindowSession = null
  }
}

function applyAutoContrast(): void {
  const source = activeSource
  const contrast =
    source && source.kind !== 'synthetic'
      ? autoContrastStates.get(source)
      : null
  if (
    !contrast?.window ||
    !source ||
    !nv ||
    !hasActiveViewerVolume()
  ) {
    return
  }
  manualWindowRevision++
  autoWindowSession = null
  contrast.automatic = true
  contrast.source.defaultWindow = contrast.window
  setWindowControls(contrast.window, contrast.source.dtype)
  window.clearTimeout(windowUpdateHandle)
  const revision = manualWindowRevision
  const volumeIndex = volumeIndexForSource(contrast.source)
  const exactWindow = contrast.window
  if (volumeIndex < 0) {
    if (nvSlideLayoutActive()) commitAppliedWindow(source, exactWindow)
    return
  }
  void nv
    .setVolume(volumeIndex, {
      calMin: exactWindow.min,
      calMax: exactWindow.max,
    })
    .then(() => {
      if (manualWindowRevision !== revision) return
      commitAppliedWindow(source, exactWindow)
    })
    .catch((error: unknown) => {
      status(`Automatic contrast failed: ${errorText(error)}`, { error: true })
    })
}

function handleWindowInput(): void {
  manualWindowRevision++
  autoWindowSession = null
  const source = activeSource
  if (source && source.kind !== 'synthetic') {
    const contrast = autoContrastStates.get(source)
    if (contrast) contrast.automatic = false
  }
  scheduleWindowUpdate()
}

function handleWindowRangeInput(changed: 'min' | 'max'): void {
  const lower = Number(els.windowMin.min) || 0
  const upper = Math.max(lower + 1, Number(els.windowMax.max) || 1)
  let min = Math.min(upper - 1, Math.max(lower, Number(els.windowMin.value)))
  let max = Math.min(upper, Math.max(lower + 1, Number(els.windowMax.value)))
  if (min >= max) {
    if (changed === 'min') min = Math.max(lower, max - 1)
    else max = Math.min(upper, min + 1)
  }
  const values = windowLevelWidth({ min, max })
  els.windowLevel.value = String(values.level)
  els.windowWidth.value = String(values.width)
  handleWindowInput()
}

async function applyColormap(): Promise<void> {
  if (!nv) return
  const runtime = activeStainRuntime()
  if (runtime) runtime.colormap = els.colormap.value
  const volumeIndex = activeVolumeIndex()
  if (volumeIndex < 0) {
    updateUrlFromControls()
    return
  }
  try {
    await nv.setVolume(volumeIndex, { colormap: els.colormap.value })
    updateUrlFromControls()
  } catch (error) {
    status(`Colour map update failed: ${errorText(error)}`, { error: true })
  }
}

function scheduleWindowUpdate(): void {
  syncWindowControlValues()
  delete els.canvas.dataset.windowMin
  delete els.canvas.dataset.windowMax
  window.clearTimeout(windowUpdateHandle)
  windowUpdateHandle = window.setTimeout(() => {
    const source = activeSource
    if (!nv || !source || !hasActiveViewerVolume()) return
    const revision = manualWindowRevision
    const win = windowFromLevelWidth(
      Number(els.windowLevel.value),
      Number(els.windowWidth.value),
    )
    source.defaultWindow = win
    const volumeIndex = activeVolumeIndex()
    if (volumeIndex < 0) {
      if (nvSlideLayoutActive()) commitAppliedWindow(source, win)
      return
    }
    void nv
      .setVolume(volumeIndex, { calMin: win.min, calMax: win.max })
      .then(() => {
        if (manualWindowRevision !== revision) return
        commitAppliedWindow(source, win)
      })
      .catch((error: unknown) => {
        status(`Window update failed: ${errorText(error)}`, { error: true })
      })
  }, 60)
}

function currentSourceKind(): SourceKind {
  return els.source.value === 'synthetic' ? 'synthetic' : 'omezarr'
}

interface RegisteredLocalZarrStore {
  id: string
  label: string
  store: zarr.AsyncReadable
  mountAlias: string
}

const localMounts = getSharedLocalMounts(window)
const localStoreRegistry = new Map<string, RegisteredLocalZarrStore>()
let nextLocalStoreSeq = 1

function registerLocalZarrStore(
  label: string,
  store: zarr.AsyncReadable,
  mountAlias: string,
): string {
  const id = `${LOCAL_STORE_PREFIX}${nextLocalStoreSeq++}`
  localStoreRegistry.set(id, { id, label, store, mountAlias })
  return id
}

function customStoreUrls(): string[] {
  const values = [...els.zarrUrls.querySelectorAll<HTMLInputElement>('input[type="url"]')]
    .map((input) => input.value.trim())
    .filter(Boolean)
  return [...new Set(values)]
}

function selectedLocalStoreUrls(): string[] {
  const value = els.localStoreSelect.value
  return value && localStoreRegistry.has(value) ? [value] : []
}

function customProfile(rawUrl: string): OmezarrProfile {
  const local = localStoreRegistry.get(rawUrl)
  if (local) {
    return {
      id: local.id,
      name: local.label,
      storeUrl: () => local.id,
      defaultLevel: 0,
      defaultWindow: { min: 0, max: 65535 },
      transportLabel: 'local OME-Zarr folder',
      preferCoarsestLevel: true,
    }
  }
  return {
    id: rawUrl || 'custom-omezarr',
    name: customStoreName(rawUrl),
    storeUrl: () => normalizeZarrStoreUrl(rawUrl),
    defaultLevel: 0,
    defaultWindow: { min: 0, max: 65535 },
    transportLabel: 'custom S3 OME-Zarr chunk objects',
    preferCoarsestLevel: true,
  }
}

function currentStoreUrls(): string[] {
  const layer = activeStainLayer()
  if (layer) return layer.storeUrls
  if (els.source.value === 'local') return selectedLocalStoreUrls()
  return els.source.value === 'custom' ? customStoreUrls() : []
}

function activeStainLayer(): StainLayer | null {
  return stainLayers.find(({ id }) => id === activeStainLayerId) ?? null
}

function activeStainRuntime(): StainLayerRuntime | null {
  return activeStainLayerId
    ? (stainLayerRuntimes.get(activeStainLayerId) ?? null)
    : null
}

function volumeForRuntime(runtime: StainLayerRuntime): NVImage | null {
  return runtime.chunkedVolume?.volume ?? runtime.proxyVolume
}

function volumeIndexForRuntime(runtime: StainLayerRuntime): number {
  const target = volumeForRuntime(runtime)
  if (!nv || !target) return -1
  return nv.volumes.findIndex(
    (volume) => volume === target || volume.id === target.id,
  )
}

function hasActiveViewerVolume(): boolean {
  return Boolean(
    nv &&
      (nv.volumes.length > 0 ||
        (nvSlideLayoutActive() && activeSource && activeChunkSource)),
  )
}

function volumeIndexForSource(
  source: OmezarrSource | OmezarrMosaicSource,
): number {
  const runtime = [...stainLayerRuntimes.values()].find(
    (candidate) => candidate.source === source,
  )
  if (runtime) return volumeIndexForRuntime(runtime)
  if (!nv || activeSource !== source || !chunkedVolume) return -1
  return nv.volumes.findIndex(
    (volume) =>
      volume === chunkedVolume?.volume || volume.id === chunkedVolume?.volume.id,
  )
}

function windowForStainRuntime(runtime: StainLayerRuntime): DisplayWindow {
  const contrast = autoContrastStates.get(runtime.source)
  return resolveIntensityWindow(
    runtime.source.defaultWindow,
    contrast?.window ?? null,
    contrast?.automatic ?? false,
  )
}

function activeVolumeIndex(): number {
  const runtime = activeStainRuntime()
  if (runtime) return volumeIndexForRuntime(runtime)
  return nv && nv.volumes.length > 0 ? 0 : -1
}

function activeVolume(): NVImage | null {
  const index = activeVolumeIndex()
  return index >= 0 ? (nv?.volumes[index] ?? null) : null
}

function syncStainLayerTelemetry(): void {
  els.canvas.dataset.loadedStainLayers = [...stainLayerRuntimes.keys()].join(',')
  els.canvas.dataset.visibleStainLayers =
    activeStainLayerId && stainLayerRuntimes.has(activeStainLayerId)
      ? activeStainLayerId
      : ''
  els.canvas.dataset.niivueVolumeOpacities = nv
    ? nv.volumes.map(({ opacity }) => String(opacity)).join(',')
    : ''
  els.canvas.dataset.niivueBaseStainLayer = nv
    ? ([...stainLayerRuntimes.values()].find(
        (runtime) => volumeIndexForRuntime(runtime) === 0,
      )?.layerId ?? '')
    : ''
}

function activateStainRuntime(runtime: StainLayerRuntime): void {
  activeSource = runtime.source
  activeReadSession = runtime.readSession
  chunkedVolume = runtime.chunkedVolume
  activeChunkSource = runtime.chunkSource
  chunkPlan = runtime.chunkedVolume?.currentPlan ?? null
  currentDetailLevel = runtime.detailLevel
  lastAdaptiveRequestKey = runtime.lastAdaptiveRequestKey
  requestedBaseLevel = runtime.source.baseLevel
  const win = windowForStainRuntime(runtime)
  runtime.source.defaultWindow = win
  setWindowControls(win, runtime.source.dtype)
  els.autoContrast.disabled =
    isDirectColorModel(runtime.source.colorModel) ||
    !autoContrastStates.get(runtime.source)?.window
  els.colormap.value =
    runtime.chunkedVolume?.volume.colormap ?? runtime.colormap
  syncDisplayControlsForSource(runtime.source)
  syncZarrLevelControl()
  syncActiveLodIndicator(chunkPlan)
  syncViewControls()
  syncDownloadControl()
  syncNvSlideView()
}

function waitForStainLayerUploads(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    let sawUploadWork = false
    let idleSince: number | null = null
    let timerId: number | null = null
    let settled = false
    const finish = (cb: () => void) => {
      if (settled) return
      settled = true
      if (timerId !== null) {
        window.clearTimeout(timerId)
        timerId = null
      }
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = () => finish(() => reject(signal?.reason))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const check = () => {
      if (settled) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      const stream = nv?.chunkStreamStats()
      const elapsed = performance.now() - startedAt
      const hasUploadWork = Boolean(
        stats.activeReads > 0 ||
          (stream && (stream.pending > 0 || stream.inFlight > 0)),
      )
      if (hasUploadWork) {
        sawUploadWork = true
        idleSince = null
      } else if (sawUploadWork || elapsed >= 250) {
        idleSince ??= performance.now()
        if (performance.now() - idleSince >= 150) {
          finish(resolve)
          return
        }
      }
      if (elapsed > 120_000) {
        finish(() => reject(new Error('Timed out waiting for streamed stain tiles')))
        return
      }
      timerId = window.setTimeout(check, 50)
    }
    check()
  })
}

async function waitForStainLayerRefocus(
  controller: NVChunkedVolume,
): Promise<void> {
  await controller.whenRefocusIdle()
  await waitForStainLayerUploads()
}

function applyCurrentStainLayerVisibility(
  activeLayerId?: string | null,
): Promise<void> {
  return stainLayerDisplayQueue
    .run((signal) => updateStainLayerVisibilityNow(signal, activeLayerId))
    .then(() => undefined)
}

async function updateStainLayerVisibilityNow(
  signal: AbortSignal,
  activeLayerId?: string | null,
): Promise<void> {
  if (!nv) return
  const windowRevisionAtStart = manualWindowRevision
  const selectedLayerId = activeLayerId ?? activeStainLayerId
  const selectedRuntime = selectedLayerId
    ? (stainLayerRuntimes.get(selectedLayerId) ?? null)
    : null
  const selectedVolumeIndex = selectedRuntime
    ? volumeIndexForRuntime(selectedRuntime)
    : -1
  const shouldPromoteSelected = selectedVolumeIndex > 0
  const changes = stainLayers.flatMap((layer) => {
    const runtime = stainLayerRuntimes.get(layer.id)
    if (!runtime) return []
    const volumeIndex = volumeIndexForRuntime(runtime)
    if (volumeIndex < 0) return []
    const volume = nv!.volumes[volumeIndex]
    const visible = layer.id === selectedLayerId ? 1 : 0
    if (!volume || Math.abs((volume.opacity ?? 1) - visible) < 1e-6) {
      return []
    }
    return [{ volume, opacity: visible }]
  })
  if (changes.length === 0 && !shouldPromoteSelected && !selectedRuntime) {
    syncStainLayerTelemetry()
    return
  }

  if (selectedRuntime && !selectedRuntime.chunkedVolume && nvSlideLayoutActive()) {
    for (const { volume, opacity } of changes) volume.opacity = opacity
    if (shouldPromoteSelected) {
      await nv.moveVolumeToBottom(selectedVolumeIndex)
    }
    const selectedWindow = windowForStainRuntime(selectedRuntime)
    if (selectedWindow && manualWindowRevision === windowRevisionAtStart) {
      selectedRuntime.source.defaultWindow = selectedWindow
      const activeIndex = volumeIndexForRuntime(selectedRuntime)
      if (activeIndex >= 0) {
        const vol = nv.volumes[activeIndex]
        if (vol) {
          vol.cal_min = selectedWindow.min
          vol.cal_max = selectedWindow.max
        }
      }
      if (selectedLayerId === activeStainLayerId) {
        setWindowControls(selectedWindow, selectedRuntime.source.dtype)
        commitAppliedWindow(selectedRuntime.source, selectedWindow)
      }
    }
    syncStainLayerTelemetry()
    return
  }

  // A full NiiVue volume update while its asynchronous upload pump is active
  // can strand pending streamed bricks. Wait for the current working set,
  // then update every layer in one renderer transaction.
  await waitForStainLayerUploads(signal)
  signal.throwIfAborted()
  for (const { volume, opacity } of changes) volume.opacity = opacity
  if (shouldPromoteSelected) {
    // NiiVue treats volume 0 as the streamed base. Keep all stain runtimes and
    // their GPU caches, but move the exclusively selected stain into that slot.
    await nv.moveVolumeToBottom(selectedVolumeIndex)
  } else if (changes.length > 0) {
    await nv.updateGLVolume()
  }
  signal.throwIfAborted()
  nv.rebakeChunkedOverlays()
  // Resolve the window after streamed uploads settle so a stain whose useful
  // signal arrives in a later chunk receives the estimator's final range.
  const selectedWindow = selectedRuntime
    ? windowForStainRuntime(selectedRuntime)
    : null
  if (
    selectedRuntime &&
    selectedWindow &&
    manualWindowRevision === windowRevisionAtStart
  ) {
    const activeIndex = volumeIndexForRuntime(selectedRuntime)
    if (activeIndex >= 0) {
      selectedRuntime.source.defaultWindow = selectedWindow
      await nv.setVolume(activeIndex, {
        calMin: selectedWindow.min,
        calMax: selectedWindow.max,
      })
      signal.throwIfAborted()
      if (
        selectedLayerId === activeStainLayerId &&
        manualWindowRevision === windowRevisionAtStart
      ) {
        setWindowControls(selectedWindow, selectedRuntime.source.dtype)
        commitAppliedWindow(selectedRuntime.source, selectedWindow)
      }
    }
  }
  nv.drawScene()
  syncStainLayerTelemetry()
}

async function removeStainLayerRuntime(layerId: string): Promise<void> {
  const runtime = stainLayerRuntimes.get(layerId)
  if (!runtime) return
  runtime.readSession.abort('Stain layer removed')
  runtime.chunkedVolume?.dispose()
  const volumeIndex = volumeIndexForRuntime(runtime)
  stainLayerRuntimes.delete(layerId)
  if (nv && volumeIndex >= 0) {
    nv.model.removeVolume(volumeIndex)
    await nv.updateGLVolume()
  }
  syncStainLayerTelemetry()
}

function selectedStoreUrls(): Set<string> {
  return new Set(stainLayers.flatMap(({ storeUrls }) => storeUrls))
}

function layerNameForGroup(group: DandiZarrAssetGroup): string {
  const detail = [
    group.run ? `run ${group.run}` : null,
    group.variant?.replaceAll('_', ' ') ?? null,
  ].filter(Boolean)
  return `${group.stain} · sample ${group.sample}${detail.length > 0 ? ` · ${detail.join(' · ')}` : ''}`
}

function syncUrlRowControls(): void {
  const rows = [...els.zarrUrls.querySelectorAll<HTMLElement>('.zarr-url-row')]
  rows.forEach((row, index) => {
    const input = row.querySelector<HTMLInputElement>('input[type="url"]')
    if (input) input.setAttribute('aria-label', `OME-Zarr store URL ${index + 1}`)
    const remove = row.querySelector<HTMLButtonElement>('.remove-url-button')
    if (remove) {
      remove.hidden = false
      remove.disabled = rows.length === 1 && !input?.value.trim()
      remove.setAttribute('aria-label', `Remove OME-Zarr store ${index + 1}`)
    }
  })
}

function createStoreRemoveButton(
  accessibleLabel: string,
  onRemove: () => void,
): HTMLButtonElement {
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'remove-url-button'
  remove.textContent = 'Remove'
  remove.setAttribute('aria-label', accessibleLabel)
  remove.addEventListener('click', onRemove)
  return remove
}

async function reloadAfterStoreRemoval(): Promise<void> {
  updateUrlFromControls()
  if (currentStoreUrls().length > 0) {
    await reloadVolume({ reloadSource: true, preserveView: true })
    return
  }
  activeReadSession?.abort('OME-Zarr store removed')
  activeReadSession = null
  await disposeChunkedVolume()
  activeSource = null
  chunkPlan = null
  syncZarrLevelControl()
  syncActiveLodIndicator(null)
  syncDownloadControl()
  showEmptyState(emptySourceMessage())
}

function updateActiveCustomLayerFromControls(): void {
  const layer = activeStainLayer()
  if (!layer || layer.source !== 'custom') return
  const storeUrls = customStoreUrls()
  if (storeUrls.length === 0) return
  stainLayers = updateStainLayer(stainLayers, layer.id, {
    name: els.customStainName.value,
    storeUrls,
  })
  renderStainLayers()
}

async function removeCustomUrlRow(
  row: HTMLElement,
  input: HTMLInputElement,
): Promise<void> {
  const layerBeforeRemoval = activeStainLayer()
  const wasLoadedLayer = Boolean(
    layerBeforeRemoval && stainLayerRuntimes.has(layerBeforeRemoval.id),
  )
  const rows = [...els.zarrUrls.querySelectorAll<HTMLElement>('.zarr-url-row')]
  if (rows.length === 1) input.value = ''
  else row.remove()
  shouldInitializeCustomSource = true
  syncUrlRowControls()
  const layer = activeStainLayer()
  if (layer?.source === 'custom') {
    stainLayers = updateStainLayer(stainLayers, layer.id, {
      name: els.customStainName.value,
      storeUrls: customStoreUrls(),
    })
    if (!stainLayers.some(({ id }) => id === layer.id)) {
      activeStainLayerId = stainLayers[0]?.id ?? null
      await removeStainLayerRuntime(layer.id)
    }
    syncControlsToActiveLayer()
    renderStainLayers()
  }
  if (wasLoadedLayer) {
    await reloadAfterStoreRemoval()
  } else {
    updateUrlFromControls()
  }
}

function addCustomUrlInput(value = ''): HTMLInputElement {
  const row = document.createElement('div')
  row.className = 'zarr-url-row'
  const input = document.createElement('input')
  input.type = 'url'
  input.inputMode = 'url'
  input.placeholder = 'https://example.org/image.ome.zarr'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.value = value
  const remove = createStoreRemoveButton('Remove OME-Zarr store', () => {
    removeCustomUrlRow(row, input).catch(reportViewerActionError)
  })
  input.addEventListener('input', () => {
    cancelExampleForControlEdit()
    shouldInitializeCustomSource = true
    syncUrlRowControls()
    if (!activeExampleRollback) updateActiveCustomLayerFromControls()
    updateUrlFromControls()
  })
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    loadCustomSourceFromInput()
  })
  row.append(input, remove)
  els.zarrUrls.append(row)
  syncUrlRowControls()
  return input
}

function setCustomStoreUrls(urls: string[]): void {
  const uniqueUrls = [...new Set(urls.map((url) => url.trim()).filter(Boolean))]
  const rows = [...els.zarrUrls.querySelectorAll<HTMLElement>('.zarr-url-row')]
  for (const row of rows.slice(1)) row.remove()
  els.zarrUrl.value = uniqueUrls[0] ?? ''
  for (const url of uniqueUrls.slice(1)) addCustomUrlInput(url)
  shouldInitializeCustomSource = true
  syncUrlRowControls()
}

const STAIN_SOURCE_LABELS: Record<OmezarrSourceId, string> = {
  dandi: 'DANDI',
  nextbrain: 'NextBrain',
  custom: 'Custom URL',
  local: 'Local folder',
}

function renderStainLayers(): void {
  els.stainLayers.replaceChildren()
  els.stainLayersControl.hidden = stainLayers.length === 0
  els.clearDandiSelection.disabled = stainLayers.length === 0

  for (const layer of stainLayers) {
    const row = document.createElement('div')
    row.className = 'stain-layer-row'
    const main = document.createElement('div')
    main.className = 'stain-layer-main'
    const select = document.createElement('button')
    select.type = 'button'
    select.className = 'stain-layer-select'
    select.setAttribute('aria-pressed', String(layer.id === activeStainLayerId))
    select.setAttribute('aria-label', `Show ${layer.name} stain layer`)
    const name = document.createElement('strong')
    name.textContent = layer.name
    const metadata = document.createElement('small')
    metadata.textContent =
      layer.source === 'nextbrain'
        ? STAIN_SOURCE_LABELS.nextbrain
        : `${layer.storeUrls.length} translated chunk${layer.storeUrls.length === 1 ? '' : 's'} · ${STAIN_SOURCE_LABELS[layer.source]}`
    select.append(name, metadata)
    select.addEventListener('click', () => {
      selectStainLayer(layer.id, true).catch(reportViewerActionError)
    })

    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'stain-layer-remove'
    remove.textContent = 'Remove'
    remove.setAttribute('aria-label', `Remove ${layer.name} stain layer`)
    remove.addEventListener('click', () => {
      removeStainLayer(layer.id).catch(reportViewerActionError)
    })
    main.append(select, remove)

    row.append(main)
    els.stainLayers.append(row)
  }
}

async function disposeOrphanStainRuntimes(): Promise<void> {
  const listedIds = new Set(stainLayers.map((layer) => layer.id))
  const orphanIds = [...stainLayerRuntimes.keys()].filter(
    (id) => !listedIds.has(id),
  )
  for (const id of orphanIds) {
    await removeStainLayerRuntime(id)
  }
  if (orphanIds.length > 0) {
    await applyCurrentStainLayerVisibility()
  }
}

async function awaitPendingWithSignal<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) throw signal.reason
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function loadSelectedStainLayerRuntime(
  id: string,
  signal?: AbortSignal,
  options: {
    preserveView?: boolean
    onRuntimeCreated?: (runtime: StainLayerRuntime) => void
  } = {},
): Promise<StainLayerRuntime | null> {
  const existing = stainLayerRuntimes.get(id)
  if (existing && !existing.readSession.lifetimeSignal.aborted) return existing
  if (existing) await removeStainLayerRuntime(id)
  if (!nv || signal?.aborted) return null
  while (stainLayerRuntimeLoads.has(id)) {
    const pending = stainLayerRuntimeLoads.get(id)!
    try {
      const resolved = await awaitPendingWithSignal(pending, signal)
      if (resolved && !resolved.readSession.lifetimeSignal.aborted) {
        return resolved
      }
    } catch {
      // A previous cancelled or failed load should not poison a new caller,
      // and cancelling our own signal stops waiting without aborting the owner.
    }
    if (signal?.aborted || !nv) return null
    const afterPending = stainLayerRuntimes.get(id)
    if (afterPending && !afterPending.readSession.lifetimeSignal.aborted) {
      return afterPending
    }
    if (afterPending) await removeStainLayerRuntime(id)
  }

  const dispatchEpoch = sceneEpoch
  const targetLayer = stainLayers.find((layer) => layer.id === id)
  if (!targetLayer) return null
  const targetStoreUrls = [...targetLayer.storeUrls]
  const targetLayerName = targetLayer.name

  const load = (async () => {
    stainLayerSceneMutationDepth++
    try {
      await waitForAdaptiveLodIdle()
      if (dispatchEpoch !== sceneEpoch || signal?.aborted) return null
      await disposeOrphanStainRuntimes()
      if (dispatchEpoch !== sceneEpoch || signal?.aborted) return null
      if (stainLayerRuntimes.size > 0) await waitForStainLayerUploads(signal)
      if (dispatchEpoch !== sceneEpoch || signal?.aborted) return null
      await applyCurrentStainLayerVisibility(id)
      await reloadVolume({
        reloadSource: true,
        preserveView: options.preserveView ?? true,
        signal,
        dispatchEpoch,
        targetLayerId: id,
        targetStoreUrls,
        targetLayerName,
        onRuntimeCreated: options.onRuntimeCreated,
      })
      return stainLayerRuntimes.get(id) ?? null
    } finally {
      stainLayerSceneMutationDepth--
      flushDeferredAdaptiveLod()
    }
  })()
  stainLayerRuntimeLoads.set(id, load)
  try {
    return await load
  } finally {
    if (stainLayerRuntimeLoads.get(id) === load) {
      stainLayerRuntimeLoads.delete(id)
    }
  }
}

function syncControlsToActiveLayer(): void {
  const layer = activeStainLayer()
  if (!layer) {
    renderSelectedDandiStores()
    syncSourceControls()
    return
  }
  els.source.value = layer.source
  if (layer.source === 'custom') {
    els.customStainName.value = layer.name
    setCustomStoreUrls(layer.storeUrls)
  } else if (layer.source === 'nextbrain' && layer.storeUrls[0]) {
    const subjectId = nextbrainSubjectForStoreUrl(layer.storeUrls[0])
    if (subjectId) selectNextbrainSubject(subjectId)
  }
  renderSelectedDandiStores()
  syncSourceControls()
}

async function selectStainLayer(id: string, reload: boolean): Promise<void> {
  const layer = stainLayers.find((candidate) => candidate.id === id)
  if (!layer) return
  resetRenderCropForSourceChange()
  activeStainLayerId = id
  shouldInitializeCustomSource = true
  syncControlsToActiveLayer()
  renderStainLayers()
  updateUrlFromControls()
  const runtime = stainLayerRuntimes.get(id)
  if (runtime) {
    activateStainRuntime(runtime)
    await applyCurrentStainLayerVisibility(id)
    scheduleAdaptiveLod(true)
    nv?.drawScene()
    return
  }
  await applyCurrentStainLayerVisibility()
  if (!reload || !nv) return
  abortPendingNonStainLoad('Stain layer selection superseded non-stain load')
  await loadSelectedStainLayerRuntime(id)
}

async function removeStainLayer(id: string): Promise<void> {
  agentLayerRoots.delete(id)
  const index = stainLayers.findIndex((layer) => layer.id === id)
  if (index < 0) return
  const removedWasActive = activeStainLayerId === id
  const removedWasLoaded = stainLayerRuntimes.has(id)
  await removeStainLayerRuntime(id)
  stainLayers = stainLayers.filter((layer) => layer.id !== id)
  if (removedWasActive) {
    activeStainLayerId =
      stainLayers[Math.min(index, stainLayers.length - 1)]?.id ?? null
  }
  shouldInitializeCustomSource = true
  syncControlsToActiveLayer()
  renderStainLayers()
  syncDandiGroupActions()
  if (removedWasActive && activeStainLayerId) {
    await selectStainLayer(activeStainLayerId, true)
  } else {
    if (removedWasLoaded) await applyCurrentStainLayerVisibility()
    updateUrlFromControls()
  }
}

function addLayer(
  name: string,
  source: OmezarrSourceId,
  storeUrls: readonly string[],
): { layer: StainLayer; added: boolean } {
  const result = addStainLayer(stainLayers, { name, source, storeUrls })
  stainLayers = result.layers
  activeStainLayerId = result.layer.id
  shouldInitializeCustomSource = true
  syncControlsToActiveLayer()
  renderStainLayers()
  syncDandiGroupActions()
  updateUrlFromControls()
  return result
}

function commitCustomLayer(): StainLayer {
  const urls = customStoreUrls()
  if (urls.length === 0) {
    throw new Error('Add at least one OME-Zarr store URL before loading')
  }
  const existing = activeStainLayer()
  if (existing) agentLayerRoots.delete(existing.id)
  if (existing?.source === 'custom') {
    stainLayers = updateStainLayer(stainLayers, existing.id, {
      name: els.customStainName.value || customStoreName(urls[0]!),
      storeUrls: urls,
    })
    renderStainLayers()
    updateUrlFromControls()
    return activeStainLayer()!
  }
  return addLayer(
    els.customStainName.value || customStoreName(urls[0]!),
    'custom',
    urls,
  ).layer
}

function startNewCustomLayer(): void {
  activeStainLayerId = null
  els.source.value = 'custom'
  els.customStainName.value = ''
  setCustomStoreUrls([])
  shouldInitializeCustomSource = true
  renderSelectedDandiStores()
  renderStainLayers()
  syncSourceControls()
  updateUrlFromControls()
  els.customStainName.focus()
}

function syncDandiGroupActions(): void {
  const selectedUrls = selectedStoreUrls()
  for (const button of els.dandiResults.querySelectorAll<HTMLButtonElement>(
    '.dandi-add-store',
  )) {
    const added = selectedUrls.has(button.dataset.storeUrl ?? '')
    button.disabled = added
    button.textContent = added ? 'Added' : 'Add'
  }
  for (const button of els.dandiResults.querySelectorAll<HTMLButtonElement>(
    '.dandi-add-group',
  )) {
    const group = dandiGroupByAddButton.get(button)
    if (!group) continue
    const groupUrls = group.members.map(({ asset }) => asset.storeUrl)
    const exists = stainLayers.some(
      (layer) =>
        layer.source === 'dandi' &&
        layer.storeUrls.length === groupUrls.length &&
        groupUrls.every((url) => layer.storeUrls.includes(url)),
    )
    button.disabled = exists
    button.textContent =
      exists ? 'Layer added' : `Add layer · ${group.members.length} chunks`
  }
}

function renderSelectedDandiStores(): void {
  const layer = activeStainLayer()
  const selectedDandiStoreUrls = layer?.source === 'dandi' ? layer.storeUrls : []
  els.dandiSelectedStores.replaceChildren()
  els.dandiSelectedStores.hidden =
    els.source.value !== 'dandi' || selectedDandiStoreUrls.length === 0
  if (selectedDandiStoreUrls.length === 0) return

  const heading = document.createElement('strong')
  heading.className = 'selected-store-heading'
  heading.textContent = `${layer?.name ?? 'Selected stain'} chunks`
  els.dandiSelectedStores.append(heading)

  const scroll = document.createElement('div')
  scroll.className = 'selected-store-scroll'
  els.dandiSelectedStores.append(scroll)

  selectedDandiStoreUrls.forEach((storeUrl, index) => {
    const row = document.createElement('div')
    row.className = 'selected-store-row'
    const name = document.createElement('span')
    const asset = dandiAssetByStoreUrl.get(storeUrl)
    name.textContent =
      asset?.path.split('/').at(-1) ?? customStoreName(storeUrl)
    name.title = storeUrl
    const remove = createStoreRemoveButton(`Remove DANDI store ${index + 1}`, () => {
      removeSelectedDandiStore(layer, storeUrl).catch(reportViewerActionError)
    })
    row.append(name, remove)
    scroll.append(row)
  })
}

async function removeSelectedDandiStore(layer: StainLayer | null, storeUrl: string): Promise<void> {
  if (!layer) return
  stainLayers = updateStainLayer(stainLayers, layer.id, {
    name: layer.name,
    storeUrls: layer.storeUrls.filter((selectedUrl) => selectedUrl !== storeUrl),
  })
  if (!stainLayers.some(({ id }) => id === layer.id)) {
    activeStainLayerId = stainLayers[0]?.id ?? null
    await removeStainLayerRuntime(layer.id)
  }
  shouldInitializeCustomSource = true
  renderStainLayers()
  renderSelectedDandiStores()
  syncDandiGroupActions()
  status('Store removed. Updating the viewer…', { progress: null })
  await reloadAfterStoreRemoval()
  if (activeSource) status('Store removed')
}

async function clearSelectedDandiAssets(): Promise<void> {
  if (stainLayers.length === 0) return
  stainLayers = []
  activeStainLayerId = null
  shouldInitializeCustomSource = true
  renderStainLayers()
  renderSelectedDandiStores()
  syncDandiGroupActions()
  status('All stain layers cleared. Updating the viewer…', { progress: null })
  await reloadAfterStoreRemoval()
  status('All stain layers cleared.')
}

function createDandiChunkResult(
  asset: DandiZarrAsset,
  chunk: number | null = null,
  layerName = asset.path.split('/').at(-1) ?? 'DANDI stain',
): HTMLElement {
  const row = document.createElement('div')
  row.className = 'dandi-result'
  const copy = document.createElement('span')
  const title = document.createElement('strong')
  title.textContent =
    chunk === null ? (asset.path.split('/').at(-1) ?? asset.path) : `Chunk ${chunk}`
  const metadata = document.createElement('small')
  metadata.textContent = `${formatBytes(asset.size)} · ${asset.path.split('/').at(-1) ?? asset.path}`
  copy.append(title, metadata)
  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'dandi-add-store'
  add.dataset.storeUrl = asset.storeUrl
  add.textContent = 'Add'
  add.setAttribute('aria-label', `Add ${title.textContent} store`)
  add.addEventListener('click', () => addDandiAssets(layerName, [asset]))
  row.append(copy, add)
  return row
}

function addDandiAssets(name: string, assets: DandiZarrAsset[]): void {
  const matchingLayer = stainLayers.find(
    (layer) => layer.source === 'dandi' && layer.name === name,
  )
  if (matchingLayer) {
    const nextUrls = [
      ...new Set([...matchingLayer.storeUrls, ...assets.map(({ storeUrl }) => storeUrl)]),
    ]
    const addedCount = nextUrls.length - matchingLayer.storeUrls.length
    stainLayers = updateStainLayer(stainLayers, matchingLayer.id, {
      name,
      storeUrls: nextUrls,
    })
    activeStainLayerId = matchingLayer.id
    shouldInitializeCustomSource = true
    syncControlsToActiveLayer()
    renderStainLayers()
    syncDandiGroupActions()
    updateUrlFromControls()
    status(addedCount > 0
      ? `${addedCount} chunk${addedCount === 1 ? '' : 's'} added to the ${name} layer. Press Load volume when ready.`
      : `${name} is already in the stain layer list.`)
    return
  }
  const result = addLayer(name, 'dandi', assets.map(({ storeUrl }) => storeUrl))
  status(result.added
    ? `${name} added as a stain layer. Press Load volume when ready.`
    : `${name} is already in the stain layer list.`)
}

function createDandiStainGroup(group: DandiZarrAssetGroup): HTMLElement {
  const article = document.createElement('article')
  article.className = 'dandi-stain-group'

  const header = document.createElement('div')
  header.className = 'dandi-stain-heading'
  const copy = document.createElement('span')
  const title = document.createElement('strong')
  title.textContent = group.stain
  const metadata = document.createElement('small')
  const acquisition = [
    group.run ? `run ${group.run}` : null,
    group.variant?.replaceAll('_', ' ') ?? null,
  ].filter(Boolean)
  metadata.textContent = `${group.members.length} chunk${group.members.length === 1 ? '' : 's'} · ${formatBytes(group.size)}${acquisition.length > 0 ? ` · ${acquisition.join(' · ')}` : ''}`
  copy.append(title, metadata)

  const addAll = document.createElement('button')
  addAll.type = 'button'
  addAll.className = 'dandi-add-group'
  addAll.setAttribute(
    'aria-label',
    `Add all ${group.members.length} ${group.stain} chunks from sample ${group.sample}`,
  )
  dandiGroupByAddButton.set(addAll, group)
  addAll.addEventListener('click', () => {
    addDandiAssets(
      layerNameForGroup(group),
      group.members.map(({ asset }) => asset),
    )
  })
  header.append(copy, addAll)

  const chunks = document.createElement('details')
  chunks.className = 'dandi-chunk-details'
  const summary = document.createElement('summary')
  summary.textContent = `Review ${group.members.length} chunks`
  const chunkList = document.createElement('div')
  chunkList.className = 'dandi-chunk-list'
  chunkList.append(
    ...group.members.map(({ asset, chunk }) =>
      createDandiChunkResult(asset, chunk, layerNameForGroup(group)),
    ),
  )
  chunks.append(summary, chunkList)
  article.append(header, chunks)
  return article
}

function renderDandiResults(assets: DandiZarrAsset[]): {
  groupCount: number
  ungroupedCount: number
} {
  els.dandiResults.replaceChildren()
  dandiAssetByStoreUrl.clear()
  for (const asset of assets) dandiAssetByStoreUrl.set(asset.storeUrl, asset)

  const hierarchy = buildDandiZarrAssetHierarchy(assets)
  const groupsBySubject = new Map<string, DandiZarrAssetGroup[]>()
  for (const group of hierarchy.groups) {
    const subjectGroups = groupsBySubject.get(group.subject) ?? []
    subjectGroups.push(group)
    groupsBySubject.set(group.subject, subjectGroups)
  }

  for (const [subject, subjectGroups] of groupsBySubject) {
    const subjectDetails = document.createElement('details')
    subjectDetails.className = 'dandi-subject'
    subjectDetails.open = groupsBySubject.size === 1
    const subjectSummary = document.createElement('summary')
    const subjectName = document.createElement('strong')
    subjectName.textContent = `Subject ${subject}`
    const sampleKeys = new Set(
      subjectGroups.map((group) => `${group.session}\u0000${group.sample}`),
    )
    const subjectMetadata = document.createElement('small')
    subjectMetadata.textContent = `${sampleKeys.size} sample session${sampleKeys.size === 1 ? '' : 's'} · ${subjectGroups.reduce((sum, group) => sum + group.members.length, 0).toLocaleString()} stores`
    subjectSummary.append(subjectName, subjectMetadata)
    subjectDetails.append(subjectSummary)

    const groupsBySample = new Map<string, DandiZarrAssetGroup[]>()
    for (const group of subjectGroups) {
      const sampleKey = `${group.session}\u0000${group.sample}`
      const sampleGroups = groupsBySample.get(sampleKey) ?? []
      sampleGroups.push(group)
      groupsBySample.set(sampleKey, sampleGroups)
    }

    for (const sampleGroups of groupsBySample.values()) {
      const first = sampleGroups[0]!
      const sampleDetails = document.createElement('details')
      sampleDetails.className = 'dandi-sample'
      sampleDetails.open = groupsBySample.size === 1
      const sampleSummary = document.createElement('summary')
      const sampleName = document.createElement('strong')
      sampleName.textContent = `Sample ${first.sample}`
      const sampleMetadata = document.createElement('small')
      sampleMetadata.textContent = `Session ${first.session} · ${sampleGroups.length} stain group${sampleGroups.length === 1 ? '' : 's'}`
      sampleSummary.append(sampleName, sampleMetadata)
      sampleDetails.append(sampleSummary)
      for (const group of sampleGroups) {
        sampleDetails.append(createDandiStainGroup(group))
      }
      subjectDetails.append(sampleDetails)
    }
    els.dandiResults.append(subjectDetails)
  }

  if (hierarchy.ungrouped.length > 0) {
    const ungrouped = document.createElement('details')
    ungrouped.className = 'dandi-subject'
    const summary = document.createElement('summary')
    summary.textContent = `Other results · ${hierarchy.ungrouped.length}`
    ungrouped.append(summary)
    for (const asset of hierarchy.ungrouped) {
      ungrouped.append(createDandiChunkResult(asset))
    }
    els.dandiResults.append(ungrouped)
  }

  syncDandiGroupActions()
  return {
    groupCount: hierarchy.groups.length,
    ungroupedCount: hierarchy.ungrouped.length,
  }
}

async function searchDandiAssets(): Promise<void> {
  dandiSearchController?.abort()
  const controller = new AbortController()
  dandiSearchController = controller
  els.searchDandi.disabled = true
  status('Searching DANDI…', { progress: null, onCancel: () => controller.abort() })
  els.dandiResults.replaceChildren()
  try {
    const result = await searchDandiZarrAssets(
      els.dandisetId.value.trim(),
      els.dandiVersion.value.trim(),
      els.dandiQuery.value,
      { signal: controller.signal },
    )
    if (controller.signal.aborted) return
    const hierarchy = renderDandiResults(result.assets)
    status(
      result.count === 0
        ? 'No matching OME-Zarr assets.'
        : result.complete
          ? `Showing ${result.assets.length.toLocaleString()} OME-Zarr stores in ${hierarchy.groupCount.toLocaleString()} stain group${hierarchy.groupCount === 1 ? '' : 's'}${hierarchy.ungroupedCount > 0 ? `, plus ${hierarchy.ungroupedCount.toLocaleString()} other result${hierarchy.ungroupedCount === 1 ? '' : 's'}` : ''}.`
          : `Showing the first ${result.assets.length.toLocaleString()} of ${result.count.toLocaleString()} matching OME-Zarr stores. Refine the search to browse complete stain groups.`,
    )
  } catch (error) {
    if (controller.signal.aborted) return
    status(`DANDI search failed: ${errorText(error)}`, { error: true })
  } finally {
    if (dandiSearchController === controller) {
      if (controller.signal.aborted) status('DANDI search cancelled')
      dandiSearchController = null
      els.searchDandi.disabled = false
    }
  }
}

function normalizeZarrStoreUrl(rawUrl: string): string {
  if (!rawUrl) {
    throw new Error('Paste an S3 OME-Zarr store URL before loading')
  }
  const precomputed = isPrecomputedUrl(rawUrl)
  const targetUrl = precomputed ? stripPrecomputedPrefix(rawUrl) : rawUrl
  const parsed = new URL(targetUrl)
  if (parsed.protocol === 's3:') {
    if (!parsed.hostname) throw new Error('The S3 URL is missing a bucket name')
    parsed.protocol = 'https:'
    parsed.hostname = `${parsed.hostname}.s3.amazonaws.com`
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('The Zarr URL must use https://, http://, s3://, or precomputed://')
  }
  parsed.pathname = parsed.pathname.replace(
    /\/(?:\.zattrs|\.zgroup|\.zmetadata|zarr\.json)$/,
    '',
  )
  const normalized = parsed.toString().replace(/\/$/, '')
  return precomputed ? `precomputed://${normalized}` : normalized
}

function customStoreName(rawUrl: string): string {
  if (!rawUrl) return 'Custom S3 OME-Zarr'
  try {
    const parts = new URL(rawUrl).pathname.split('/').filter(Boolean)
    return decodeURIComponent(parts.at(-1) ?? 'Custom S3 OME-Zarr')
  } catch {
    return 'Custom S3 OME-Zarr'
  }
}

function syncSourceControls(): void {
  const isOmezarr = currentSourceKind() === 'omezarr'
  const isDandi = els.source.value === 'dandi'
  const isNextbrain = els.source.value === 'nextbrain'
  if (!isOmezarr) {
    els.activeLevel.value = ''
    els.activeLevel.removeAttribute('data-levels')
  } else if (
    activeSource?.kind !== 'omezarr' &&
    activeSource?.kind !== 'omezarr-mosaic'
  ) {
    setActiveLodLoading()
  }
  els.dandiArchiveControl.hidden = !isDandi
  els.nextbrainControl.hidden = !isNextbrain
  els.localZarrControl.hidden = els.source.value !== 'local'
  els.localFilesControl.hidden = els.source.value !== 'files'
  els.zarrUrlControl.hidden = els.source.value !== 'custom'
  els.clearDandiSelection.hidden = !isDandi && !isNextbrain
  els.clearDandiSelection.disabled = stainLayers.length === 0
  els.dandiSelectedStores.hidden =
    !isDandi || activeStainLayer()?.source !== 'dandi'
  syncZarrLevelControl()
}

function pyramidLevels(
  source: LoadedSource | null,
): readonly { level: number }[] {
  if (source?.kind === 'omezarr') return source.levels
  if (source?.kind === 'omezarr-mosaic') return source.levels
  return []
}

function syncZarrLevelControl(): void {
  const isOmezarr = currentSourceKind() === 'omezarr'
  const levels = pyramidLevels(activeSource)
  const options = [new Option('Auto — adapt while zooming', 'auto')]
  for (const level of levels) {
    const suffix =
      level.level === 0
        ? ' — finest'
        : level.level === levels.length - 1
          ? ' — overview'
          : ''
    options.push(new Option(`L${level.level}${suffix}`, String(level.level)))
  }
  els.zarrLevel.replaceChildren(...options)
  const fixedIsAvailable =
    fixedZarrLevel !== null && levels.some((level) => level.level === fixedZarrLevel)
  els.zarrLevel.value = fixedIsAvailable ? String(fixedZarrLevel) : 'auto'
  els.zarrLevel.disabled = !isOmezarr || levels.length === 0
  els.zoom.min = '0'
  els.zoom.max = String(Math.max(0, levels.length - 1))
  els.zoom.step = '1'
}

function setDefaultWindowForSelectedSource(): void {
  setWindowControls({ min: 24, max: 210 }, 'uint8')
  if (currentSourceKind() === 'omezarr') {
    setWindowControls({ min: 0, max: 65535 }, 'uint16')
  }
}

function populateNextbrainCollections(): void {
  const groups = nextbrainGroups()
  els.nextbrainCollection.replaceChildren(
    ...groups.map((group) => new Option(group.label, group.id)),
  )
}

function populateNextbrainSubjects(groupId: string): void {
  const subjects = nextbrainSubjectsInGroup(groupId)
  if (groupId === 'featured') {
    els.nextbrainSubject.replaceChildren(
      ...subjects.map((subject) => new Option(subject.label, subject.id)),
    )
    return
  }
  const byCategory = new Map<string, HTMLOptGroupElement>()
  const nodes: Array<HTMLOptGroupElement | HTMLOptionElement> = []
  for (const subject of subjects) {
    if (!subject.category) {
      nodes.push(new Option(subject.label, subject.id))
      continue
    }
    let group = byCategory.get(subject.category)
    if (!group) {
      group = document.createElement('optgroup')
      group.label = subject.category
      byCategory.set(subject.category, group)
      nodes.push(group)
    }
    group.append(new Option(subject.label, subject.id))
  }
  els.nextbrainSubject.replaceChildren(...nodes)
}

function selectNextbrainSubject(subjectId: string): void {
  const targetGroup = nextbrainGroupForSubject(
    subjectId,
    undefined,
    els.nextbrainCollection.value,
  )
  if (els.nextbrainCollection.value !== targetGroup) {
    els.nextbrainCollection.value = targetGroup
    populateNextbrainSubjects(targetGroup)
  } else if (
    !Array.from(els.nextbrainSubject.options).some(
      (option) => option.value === subjectId,
    )
  ) {
    populateNextbrainSubjects(targetGroup)
  }
  els.nextbrainSubject.value = subjectId
}

function sanitizeParsedLayers(layers: StainLayer[]): StainLayer[] {
  return layers.map((layer) => {
    if (layer.source !== 'nextbrain') return layer
    const allNextbrain =
      layer.storeUrls.length > 0 &&
      layer.storeUrls.every((url) => nextbrainSubjectForStoreUrl(url) !== null)
    return allNextbrain ? layer : { ...layer, source: 'custom' }
  })
}

function committedNextbrainSubjectFromLayers(): string | null {
  for (const layer of stainLayers) {
    if (layer.source !== 'nextbrain') continue
    const subjectId = layer.storeUrls[0]
      ? nextbrainSubjectForStoreUrl(layer.storeUrls[0])
      : null
    if (subjectId) return subjectId
  }
  return null
}

function initControlsFromUrl({ params, layers, active, storeUrls }: InitialShare): void {
  populateNextbrainCollections()
  populateNextbrainSubjects(els.nextbrainCollection.value || 'featured')
  const explicitSource = params.get('source')
  stainLayers = sanitizeParsedLayers(layers)
  activeStainLayerId = active?.id ?? null
  if (!explicitSource && stainLayers.length === 0 && storeUrls.length > 0) {
    // Legacy URL-only links (without ?source=) always open as Custom URL rather
    // than being classified as the catalogue's default curated source.
    els.source.value = 'custom'
  } else {
    els.source.value = initialSource(explicitSource, hostingCatalog(document))
  }
  const requestedSubject = params.get('nextbrainSubject')
  if (
    requestedSubject &&
    nextbrainSubjects().some((subject) => subject.id === requestedSubject)
  ) {
    selectNextbrainSubject(requestedSubject)
    committedNextbrainSubject = requestedSubject
  }
  if (stainLayers.length === 0 && storeUrls.length > 0) {
    const allNextbrain = storeUrls.every(
      (url) => nextbrainSubjectForStoreUrl(url) !== null,
    )
    const source: OmezarrSourceId =
      els.source.value === 'dandi'
        ? 'dandi'
        : els.source.value === 'nextbrain' && allNextbrain
          ? 'nextbrain'
          : 'custom'
    if (els.source.value === 'nextbrain' && !allNextbrain) {
      els.source.value = 'custom'
    }
    const result = addStainLayer([], {
      name:
        source === 'dandi'
          ? 'DANDI stain'
          : source === 'nextbrain'
            ? 'NextBrain layer'
            : customStoreName(storeUrls[0]!),
      source,
      storeUrls,
    })
    stainLayers = result.layers
    activeStainLayerId = result.layer.id
  }
  const layersSubject = committedNextbrainSubjectFromLayers()
  if (layersSubject) {
    committedNextbrainSubject = layersSubject
    selectNextbrainSubject(layersSubject)
  } else if (stainLayers.length > 0) {
    committedNextbrainSubject = null
  }
  syncControlsToActiveLayer()
  renderStainLayers()
  els.dandisetId.value = params.get('dandiset') || '000108'
  els.dandiVersion.value = params.get('dandiVersion') || 'draft'
  els.dandiQuery.value = params.get('dandiQuery') || ''
  const level = params.get('level')
  if (level && /^\d+$/.test(level)) {
    requestedBaseLevel = Number(level)
  } else if (currentSourceKind() === 'omezarr') {
    requestedBaseLevel = null
  }
  const zarrLevel = params.get('zarrLevel')
  if (zarrLevel && /^\d+$/.test(zarrLevel)) {
    fixedZarrLevel = Number(zarrLevel)
    requestedBaseLevel = fixedZarrLevel
  }
  setDefaultWindowForSelectedSource()
  const shareKeys = [
    'layout',
    'zoom',
    'pan',
    'crosshair',
    'azimuth',
    'elevation',
    'scale',
    'renderPan',
    'colormap',
    'wl',
    'ww',
    'scrollZoomSpeed',
    'detailBudget',
    'equalViews',
    'crosshairVisible',
    'scaleBar',
    'stats',
    'nvslide',
  ]
  if (shareKeys.some((key) => params.has(key))) {
    initialSharedSettings = readShareState(params, defaultShareState())
    applySharedControlSettings(initialSharedSettings)
    initialSharedView = viewFromShareState(initialSharedSettings)
  }
  syncSourceControls()
}

function updateUrlFromControls(): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('state')
  url.searchParams.delete('deepZoomPrototype')
  url.searchParams.delete('variant')
  const kind = currentSourceKind()
  url.searchParams.set('source', els.source.value)
  url.searchParams.set('detailBudget', String(currentDetailBudgetGiB()))
  url.searchParams.set('layout', String(Number(els.layout.value)))
  url.searchParams.delete('equalViews')
  if (kind === 'omezarr') {
    const level = requestedBaseLevel ?? 0
    url.searchParams.set('level', String(level))
    if (fixedZarrLevel === null) {
      url.searchParams.delete('zarrLevel')
    } else {
      url.searchParams.set('zarrLevel', String(fixedZarrLevel))
    }
  } else {
    url.searchParams.delete('level')
    url.searchParams.delete('zarrLevel')
  }
  url.searchParams.delete('url')
  const shareableLayers = stainLayers.filter(
    (layer) => !layer.storeUrls.some(isLocalStoreUrl),
  )
  const shareableStoreUrls = currentStoreUrls().filter((item) => !isLocalStoreUrl(item))
  if (shareableLayers.length > 0) {
    url.searchParams.set('layers', serializeStainLayers(shareableLayers))
    const activeIsShareable = shareableLayers.some(({ id }) => id === activeStainLayerId)
    if (activeStainLayerId && activeIsShareable) url.searchParams.set('activeLayer', activeStainLayerId)
    else url.searchParams.delete('activeLayer')
    for (const storeUrl of shareableStoreUrls) url.searchParams.append('url', storeUrl)
  } else {
    url.searchParams.delete('layers')
    url.searchParams.delete('activeLayer')
    if (kind === 'omezarr' && els.source.value !== 'local') {
      for (const storeUrl of shareableStoreUrls) url.searchParams.append('url', storeUrl)
    }
  }
  if (els.source.value === 'dandi') {
    url.searchParams.set('dandiset', els.dandisetId.value.trim() || '000108')
    url.searchParams.set('dandiVersion', els.dandiVersion.value.trim() || 'draft')
    if (els.dandiQuery.value.trim()) {
      url.searchParams.set('dandiQuery', els.dandiQuery.value.trim())
    } else {
      url.searchParams.delete('dandiQuery')
    }
  } else {
    url.searchParams.delete('dandiset')
    url.searchParams.delete('dandiVersion')
    url.searchParams.delete('dandiQuery')
  }
  const shareNextbrainSubject =
    committedNextbrainSubjectFromLayers() ?? committedNextbrainSubject
  if (els.source.value === 'nextbrain' && shareNextbrainSubject) {
    url.searchParams.set('nextbrainSubject', shareNextbrainSubject)
  } else {
    url.searchParams.delete('nextbrainSubject')
  }
  window.history.replaceState(null, '', url)
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`)
  }
  return (await res.json()) as T
}

async function fetchManifest(): Promise<RangeManifest> {
  return fetchJson<RangeManifest>(MANIFEST_URL)
}

async function fetchByteRange(
  url: string,
  start: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const end = start + length - 1
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  })
  if (!res.ok) {
    stats.failures++
    throw new Error(`GET ${url} range ${start}-${end} -> ${res.status}`)
  }

  const bytes = new Uint8Array(await res.arrayBuffer())
  stats.wireBytes += bytes.byteLength

  if (res.status === 206) {
    stats.rangeHits++
    if (bytes.byteLength !== length) {
      stats.failures++
      throw new Error(
        `range ${start}-${end} returned ${bytes.byteLength}B, expected ${length}B`,
      )
    }
    recordRequest(`206 ${start}-${end}`)
    return bytes
  }

  stats.fullFileFallbacks++
  if (bytes.byteLength < end + 1) {
    stats.failures++
    throw new Error(
      `full response had ${bytes.byteLength}B, cannot slice ${start}-${end}`,
    )
  }
  recordRequest(`200 ${start}-${end}`)
  return bytes.slice(start, end + 1)
}

function recordRequest(label: string): void {
  stats.lastRequests.unshift(label)
  if (stats.lastRequests.length > 5) stats.lastRequests.pop()
}

// The layer an agent opened, by id, with the store root the person allowed in the WebMCP consent:
// every read of that layer's store stays under the root, without following a redirect
// (confined_store.js). The mark belongs to that one load: committing the layer by hand, removing it
// or a failed agent load drops it, so the person's own loads are never confined.
const agentLayerRoots = new Map<string, string>()

function createTrackedZarrFetch(
  tileReads: AbortableTaskPool,
  confineTo?: string,
  fetchChunk?: typeof fetch,
): (request: Request) => Promise<Response> {
  const exampleAssets = examples.flatMap((example) => example.files)
  const exampleRoots = examples
    .filter((example) => example.sourceUrl && example.files.some((file) => file.role === 'zarr'))
    .map((example) => example.sourceUrl)
  return async (request: Request): Promise<Response> => {
    const fetchAsset = createExampleAssetFetch(exampleAssets, {
      exampleRoots,
      fetch: confineTo === undefined && request.url.endsWith('/.zmetadata')
        ? startupMetadata.fetch
        : fetchChunk,
      onRetry: ({ status, delay }) => {
        tileReads.backOff(delay)
        recordRequest(`${status} retry ${shortZarrPath(new URL(request.url).pathname)}`)
      },
    })
    const sent = confineTo === undefined ? request : confinedRequest(confineTo, request)
    const { response, wireBytes } = await fetchAsset(sent)
    if (response.status === 429 || response.status === 503) tileReads.backOff()
    if (confineTo !== undefined) refuseRedirect(response, request.url)
    const method = request.method || 'GET'
    const url = new URL(response.url || request.url)
    const pathname = url.pathname
    const range = request.headers.get('Range')
    stats.wireBytes += wireBytes
    if (response.status === 206) {
      stats.rangeHits++
    } else if (response.status === 200 && method !== 'HEAD') {
      if (isZarrMetadataPath(pathname)) {
        stats.metadataHits++
      } else {
        stats.chunkObjectHits++
      }
    }
    if (!response.ok && response.status !== 404) {
      stats.failures++
    }

    recordRequest(
      `${response.status}${range ? ` ${range.replace(/^bytes=/, '')}` : ''} ${shortZarrPath(pathname)}`,
    )
    renderHud()
    return response
  }
}

function isZarrMetadataPath(pathname: string): boolean {
  return (
    pathname.endsWith('/zarr.json') ||
    pathname.endsWith('/.zarray') ||
    pathname.endsWith('/.zattrs') ||
    pathname.endsWith('/.zgroup') ||
    pathname.endsWith('/.zmetadata')
  )
}

function shortZarrPath(pathname: string): string {
  const marker = '/zarr/'
  const idx = pathname.indexOf(marker)
  if (idx >= 0) return pathname.slice(idx + marker.length)
  return pathname.split('/').filter(Boolean).slice(-5).join('/')
}

function multiscalesFromAttrs(attrs: OmezarrRootAttributes): NgffMultiscale[] {
  return attrs.ome?.multiscales ?? attrs.multiscales ?? []
}

function transformFromDataset(
  dataset: NgffDataset,
  multiscale: NgffMultiscale,
  axes: OmezarrAxisLayout,
  targetOutput?: string,
): SpatialTransformInspection {
  return inspectSpatialTransformMm(
    selectCoordinateTransforms(
      dataset.coordinateTransformations,
      multiscale.coordinateTransformations,
      targetOutput,
    ),
    axes.unitsMm,
    [axes.xAxis, axes.yAxis, axes.zAxis],
  )
}

function assertSupportedDtype(dtype: string): SupportedDtype {
  if (dtype === 'uint8' || dtype === 'uint16') return dtype
  throw new Error(`OME-Zarr dtype '${dtype}' is not supported by this demo`)
}

async function loadSyntheticSource(): Promise<RangeSource> {
  const manifest = await fetchManifest()
  const dtypeInfo = niftiDatatype(manifest.dtype)
  return {
    kind: 'synthetic',
    id: manifest.id,
    name: manifest.name,
    shape: manifest.shape,
    spacing: manifest.spacing,
    crosshairSpacing: manifest.spacing,
    dtype: manifest.dtype,
    colorModel: 'gray',
    datatypeCode: dtypeInfo.code,
    numBitsPerVoxel: dtypeInfo.bits,
    defaultWindow: { min: 24, max: 210 },
    chunkGrid: manifest.chunkGrid,
    chunkShape: manifest.chunkShape,
    chunkCount: manifest.chunkCount,
    sourceUrl: manifest.dataUrl,
    transportLabel: 'single shard + HTTP Range',
    dataUrl: relativeUrl(MANIFEST_URL, manifest.dataUrl),
    chunkBytes: manifest.chunkBytes,
  }
}

async function openOmezarrSource(
  profile: OmezarrProfile,
  requestedLevelInput: number | null,
  initializeWindow: boolean,
  decodedCache: DecodedChunkCache,
  readSession: ZarrReadSession,
  confineTo?: string,
  fetchChunk?: typeof fetch,
): Promise<OmezarrSource> {
  const isInitialCustomLoad = initializeWindow
  const storeUrl = profile.storeUrl()
  const precomputed = isPrecomputedUrl(storeUrl)
  const fetchUrl = precomputed ? stripPrecomputedPrefix(storeUrl) : storeUrl
  const localEntry = localStoreRegistry.get(storeUrl)
  const baseStore: zarr.AsyncReadable = localEntry
    ? localEntry.store
    : new ConcurrentRangeStore(fetchUrl, {
        fetch: createTrackedZarrFetch(readSession.tileReads, confineTo === storeUrl ? fetchUrl : undefined, fetchChunk),
      })
  const cachedStore = zarr.withByteCaching(
    withInflightReadDeduplication(baseStore),
    { cache: new ByteLruCache(ZARR_BYTE_CACHE_BYTES) },
  )
  // DANDI archive roots are already known to be Zarr. Let Zarrita try
  // consolidated metadata directly, retaining its v3 and unbundled fallbacks.
  const wrapped: WrappedMultiscaleStore = isDandiZarrStore(storeUrl)
    ? { store: cachedStore, format: 'ome-zarr' as const }
    : await wrapMultiscaleStore(cachedStore, {
        forcePrecomputed: precomputed,
        signal: readSession.signal,
      })
  let group: zarr.Group<zarr.AsyncReadable>
  try {
    const store =
      wrapped.format === 'ome-zarr'
        ? await withOptionalConsolidatedMetadata(
            wrapped.store,
            readSession.signal,
            wrapped.v3Group,
          )
        : wrapped.store
    const root = zarr.root(withDecoderPreload(store))
    const groupOptions = { kind: 'group' as const, signal: readSession.signal }
    group = wrapped.v3Group
      ? await zarr.open.v3(root, groupOptions)
      : await zarr.open(root, groupOptions)
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new Error(formatOmezarrLoadError(error, storeUrl), { cause: error })
  }
  const attrs = group.attrs as OmezarrRootAttributes
  const multiscale = multiscalesFromAttrs(attrs)[0]
  if (!multiscale) {
    throw new Error(`No OME-Zarr multiscales metadata found at ${storeUrl}`)
  }
  const levelCount = multiscale.datasets?.length ?? 0
  const requestedLevel =
    requestedLevelInput ??
    (profile.preferCoarsestLevel ? levelCount - 1 : profile.defaultLevel)
  const level = Number.isInteger(requestedLevel)
    ? Math.min(Math.max(requestedLevel, 0), Math.max(levelCount - 1, 0))
    : profile.defaultLevel
  const datasets = multiscale.datasets
  const dataset = datasets?.[level]
  if (!dataset || !datasets) {
    throw new Error(`OME-Zarr level ${level} not found in ${profile.id}`)
  }

  const rawLevels = await Promise.all(
    datasets.map(async (levelDataset, levelIndex) => {
      let openedArray: zarr.Array<zarr.DataType, zarr.AsyncReadable>
      try {
        openedArray = await zarr.open(
          group.resolve(`/${levelDataset.path}`),
          {
            kind: 'array',
            signal: readSession.signal,
          },
        )
      } catch (error) {
        if (isAbortError(error)) throw error
        throw new Error(formatOmezarrLoadError(error, storeUrl), { cause: error })
      }
      const array = withDecodedChunkCaching(openedArray, {
        cache: decodedCache,
        namespace: `${profile.id}\0${levelDataset.path}`,
      })
      const rawAxes = axesFromMultiscale(
        multiscale,
        levelDataset.coordinateTransformations,
        dimensionNamesFromArray(openedArray),
      )
      const axes = resolveOmezarrAxisLayout(rawAxes, array.shape.length)
      const shape = spatialDimensions(array.shape, axes)
      const chunkShape = spatialDimensions(array.chunks, axes)
      const chunkGrid: Shape3 = [
        Math.ceil(shape[0] / chunkShape[0]),
        Math.ceil(shape[1] / chunkShape[1]),
        Math.ceil(shape[2] / chunkShape[2]),
      ]
      const targetOutput = preferredCoordinateSystemName(
        multiscale,
        levelDataset.coordinateTransformations,
      )
      const transform = transformFromDataset(
        levelDataset,
        multiscale,
        axes,
        targetOutput,
      )
      return {
        level: levelIndex,
        path: levelDataset.path,
        axes,
        array,
        shape,
        spacing: transform.spacing,
        translation: transform.translation,
        chunkGrid,
        chunkShape,
        hasDatasetScale:
          transform.unsupportedTypes.length === 0 &&
          hasScaleTransform(levelDataset.coordinateTransformations, targetOutput),
        unsupportedTransformTypes: transform.unsupportedTypes,
      }
    }),
  )
  const resolvedSpacings = resolvePyramidLevelSpacings(rawLevels)
  if (rawLevels[0]?.axes.fallbackNote) {
    technicalLog.log(rawLevels[0].axes.fallbackNote, 'info')
  }
  const transformNotice =
    formatUnsupportedTransformNotice(
      rawLevels.flatMap((raw) => raw.unsupportedTransformTypes),
    ) ?? undefined
  if (transformNotice) {
    technicalLog.log(transformNotice, 'warning')
  }
  const levels: OmezarrLevel[] = rawLevels.map((raw, index) => {
    const spacing = resolvedSpacings[index]!
    return {
      level: raw.level,
      path: raw.path,
      axes: raw.axes,
      nativeAxial: raw.axes.isNative3dZyx && spacing.every((step) => step > 0),
      array: raw.array,
      shape: raw.shape,
      spacing,
      translation: raw.translation,
      chunkGrid: raw.chunkGrid,
      chunkShape: raw.chunkShape,
    }
  })
  const selected = levels[level]
  const finest = levels[0]
  if (!selected || !finest) {
    throw new Error(`OME-Zarr pyramid ${profile.id} has no readable levels`)
  }
  const dtype = assertSupportedDtype(finest.array.dtype)
  for (const pyramidLevel of levels) {
    if (pyramidLevel.array.dtype !== dtype) {
      throw new Error(
        `OME-Zarr level ${pyramidLevel.level} uses ${pyramidLevel.array.dtype}; all levels must use ${dtype}`,
      )
    }
  }
  const colorModel = detectOmezarrColorModel(
    attrs,
    levels.map((pyramidLevel) => pyramidLevel.array.shape),
    dtype,
    levels.map((pyramidLevel) => pyramidLevel.axes),
  )
  const labelLut =
    colorModel === 'label' ? (parseImageLabelLut(attrs) ?? undefined) : undefined
  const quant = attrs.nextbrain?.intensity_quantization
  const intensityScale =
    quant &&
    typeof quant.slope === 'number' &&
    Number.isFinite(quant.slope) &&
    quant.slope > 0
      ? {
          slope: quant.slope,
          intercept:
            typeof quant.intercept === 'number' && Number.isFinite(quant.intercept)
              ? quant.intercept
              : 0,
        }
      : undefined
  const dtypeInfo = niftiDatatype(dtype)
  const defaultWindow =
    colorModel === 'rgb'
      ? { min: 0, max: 255 }
      : colorModel === 'label'
        ? { min: 0, max: Math.max(1, labelLut?.maxId ?? dtypeInfo.displayMax) }
        : isInitialCustomLoad
          ? { min: dtypeInfo.displayMin, max: dtypeInfo.displayMax }
          : profile.defaultWindow
  if (isInitialCustomLoad && !isDirectColorModel(colorModel)) {
    setWindowControls(defaultWindow, dtype)
    shouldInitializeCustomSource = false
  }
  return {
    kind: 'omezarr',
    id: profile.id,
    name: profile.name,
    shape: finest.shape,
    spacing: finest.spacing,
    crosshairSpacing: finest.spacing,
    dtype,
    colorModel,
    labelLut,
    intensityScale,
    datatypeCode: dtypeInfo.code,
    numBitsPerVoxel: dtypeInfo.bits,
    defaultWindow,
    chunkGrid: selected.chunkGrid,
    chunkShape: selected.chunkShape,
    chunkCount:
      selected.chunkGrid[0] * selected.chunkGrid[1] * selected.chunkGrid[2],
    sourceUrl: storeUrl,
    transportLabel:
      wrapped.format === 'n5'
        ? 'N5 multiscale'
        : wrapped.format === 'precomputed'
          ? 'Neuroglancer Precomputed'
          : profile.transportLabel,
    baseLevel: level,
    levels,
    decodedCache,
    transformNotice,
  }
}

async function loadOmezarrSource(
  readSession: ZarrReadSession,
  storeUrlsOverride?: readonly string[],
  confineLayerId?: string | null,
): Promise<OmezarrSource | OmezarrMosaicSource> {
  const urls = storeUrlsOverride ? [...storeUrlsOverride] : currentStoreUrls()
  const profiles = urls.map(customProfile)
  if (profiles.length === 0) {
    throw new Error(
      els.source.value === 'dandi'
        ? 'Search DANDI and select at least one OME-Zarr asset before loading'
        : els.source.value === 'nextbrain'
          ? 'Choose a NextBrain hemisphere before loading'
          : els.source.value === 'local'
            ? 'Mount and scan a local OME-Zarr folder before loading'
            : 'Add at least one OME-Zarr store URL before loading',
    )
  }
  const decodedCache = new DecodedChunkCache(DECODED_CHUNK_CACHE_BYTES)
  const initializeWindow = shouldInitializeCustomSource
  const layerId =
    confineLayerId !== undefined ? confineLayerId : activeStainLayer()?.id ?? null
  const confineTo = layerId ? agentLayerRoots.get(layerId) : undefined
  const layerSource = stainLayers.find(layer => layer.id === layerId)?.source
  const lifetime = readSession.lifetimeSignal
  const fetchChunk = layerSource === 'dandi' && confineTo === undefined
    ? dandiChunkFetch(urls)
    : undefined
  // Only publicly addressable archive stores with a verifiable revision.
  // Local, custom, signed and agent-confined URLs never reach persistent storage.
  const planeCache = confineTo !== undefined ? undefined
    : layerSource === 'dandi' && canValidate(urls)
      ? new PlaneCache(takeDandiRevision(urls, lifetime), lifetime)
      : layerSource === 'nextbrain' && urls.every(url => nextbrainSubjectForStoreUrl(url))
        ? new PlaneCache(Promise.resolve({ key: JSON.stringify(urls), prepared: false }), lifetime)
        : undefined
  // Every store supplies its entire pyramid. Open them together, preserving
  // the input order for overlap blending and the first store's display window.
  const sources = await Promise.all(
    profiles.map((profile, index) =>
      openOmezarrSource(
        profile,
        requestedBaseLevel,
        initializeWindow && index === 0,
        decodedCache,
        readSession,
        confineTo,
        fetchChunk,
      ),
    ),
  )
  readSession.signal.throwIfAborted()
  // Use observed metadata transport only. Cross-origin stores that do not
  // expose timing information still get the bounded adaptive pool.
  if (!fetchChunk && urls.every(url => /^https?:\/\//.test(url))) {
    const prefix = new URL(urls[0]).origin + '/'
    if (urls.every(url => url.startsWith(prefix)) &&
        performance.getEntriesByType('resource').some(entry =>
          entry.name.startsWith(prefix) && (entry as PerformanceResourceTiming).nextHopProtocol === 'http/1.1')) {
      readSession.tileReads.limitToInitial()
    }
  }
  const first = sources[0]!
  requestedBaseLevel = first.baseLevel
  if (fixedZarrLevel !== null) fixedZarrLevel = first.baseLevel
  updateUrlFromControls()
  shouldInitializeCustomSource = false
  if (profiles.length === 1) {
    if (first.colorModel === 'gray') first.planeCache = planeCache
    return first
  }
  for (const source of sources) {
    if (source.dtype !== first.dtype) {
      throw new Error(
        `Store ${source.id} uses ${source.dtype}; all translated stores must use ${first.dtype}`,
      )
    }
    if (source.colorModel !== 'gray') {
      throw new Error(
        'Translated multi-store mosaics currently support single-channel grayscale OME-Zarr stores only',
      )
    }
    if (source.levels.length !== first.levels.length) {
      throw new Error(
        `Store ${source.id} has ${source.levels.length} pyramid levels; all translated stores must have ${first.levels.length}`,
      )
    }
  }
  const sharedIntensityScale =
    first.intensityScale &&
    sources.every(
      (source) =>
        source.intensityScale?.slope === first.intensityScale?.slope &&
        source.intensityScale?.intercept === first.intensityScale?.intercept,
    )
      ? first.intensityScale
      : undefined
  const mosaicLevels = first.levels.map(
    (_, levelIndex): OmezarrMosaicLevel => {
      const sourceLevels = sources.map((source) => {
        const level = source.levels[levelIndex]
        if (!level) {
          throw new Error(`Store ${source.id} has no pyramid level ${levelIndex}`)
        }
        return { source, level }
      })
      const layout = layoutTranslatedBlocks(
        sourceLevels.map(({ source, level }) => ({
          id: source.id,
          shape: level.shape,
          spacing: level.spacing,
          translation: level.translation,
        })),
      )
      const blocks = layout.blocks.map(
        (block, index): OmezarrMosaicBlock => {
          const sourceLevel = sourceLevels[index]
          if (!sourceLevel) {
            throw new Error('Translated store layout is incomplete')
          }
          return {
            ...block,
            source: sourceLevel.source,
            level: sourceLevel.level,
          }
        },
      )
      return {
        level: levelIndex,
        shape: layout.shape,
        spacing: layout.spacing,
        worldOrigin: layout.worldOrigin,
        blocks,
      }
    },
  )
  const finest = mosaicLevels[0]
  const selected = mosaicLevels[first.baseLevel]
  if (!finest || !selected) {
    throw new Error('The translated mosaic has no readable pyramid levels')
  }
  const grid = renderCropGrid(
    selected.shape,
    STREAMING_CHUNK_EDGE,
    STREAMING_CHUNK_HALO,
  )
  return {
    kind: 'omezarr-mosaic',
    planeCache,
    id: translatedMosaicId(sources.map((source) => source.id)),
    name: `${sources.length}-store translated OME-Zarr mosaic`,
    shape: finest.shape,
    spacing: finest.spacing,
    crosshairSpacing: first.crosshairSpacing,
    dtype: first.dtype,
    colorModel: 'gray',
    intensityScale: sharedIntensityScale,
    datatypeCode: first.datatypeCode,
    numBitsPerVoxel: first.numBitsPerVoxel,
    defaultWindow: first.defaultWindow,
    chunkGrid: grid,
    chunkShape: selected.shape.map((size, axis) =>
      Math.ceil(size / grid[axis]),
    ) as Shape3,
    chunkCount: grid[0] * grid[1] * grid[2],
    sourceUrl: sources.map((source) => source.sourceUrl).join(' + '),
    transportLabel: `${sources.length} translated OME-Zarr stores`,
    baseLevel: first.baseLevel,
    worldOrigin: finest.worldOrigin,
    levels: mosaicLevels,
    decodedCache,
    transformNotice: sources.find((source) => source.transformNotice)?.transformNotice,
  }
}

async function loadActiveSource(
  readSession: ZarrReadSession,
  storeUrlsOverride?: readonly string[],
  confineLayerId?: string | null,
): Promise<LoadedSource> {
  return currentSourceKind() === 'omezarr'
    ? loadOmezarrSource(readSession, storeUrlsOverride, confineLayerId)
    : loadSyntheticSource()
}

function createChunkPlan(source: RangeSource): ChunkPlan {
  const plan = chunkVolumeGrid(
    source.shape,
    source.chunkGrid,
    Math.max(...source.chunkShape),
    [0, 0, 0],
  )
  if (plan.chunks.length !== source.chunkCount) {
    throw new Error(
      `chunk plan produced ${plan.chunks.length} chunks, source has ${source.chunkCount}`,
    )
  }
  return plan
}

function createRangeChunkSource(source: RangeSource): VolumeChunkSource {
  const cache = new Map<number, Uint8Array>()
  return (request) => {
    const cached = cache.get(request.chunkIndex)
    if (cached) return cached

    const desc = request.desc
    const requestedBytes =
      desc.texDims[0] *
      desc.texDims[1] *
      desc.texDims[2] *
      request.bytesPerVoxel
    if (requestedBytes !== source.chunkBytes) {
      throw new Error(
        `chunk ${request.chunkIndex} asks for ${requestedBytes}B, fixture chunks are ${source.chunkBytes}B`,
      )
    }

    const requestKey = rangeRequestKey(request.chunkIndex)
    const currentStats = stats
    currentStats.requested.add(requestKey)
    currentStats.activeReads++
    syncTileLoadingIndicator()
    const start = request.chunkIndex * source.chunkBytes
    const next = fetchByteRange(
      source.dataUrl,
      start,
      source.chunkBytes,
      request.signal,
    ).then(
      (bytes) => {
        cache.set(request.chunkIndex, bytes)
        currentStats.completed.add(requestKey)
        currentStats.decodedBytes += bytes.byteLength
        renderHud()
        return bytes
      },
    ).finally(() => {
      currentStats.activeReads = Math.max(0, currentStats.activeReads - 1)
      syncTileLoadingIndicator()
    })
    renderHud()
    return next
  }
}

function rangeRequestKey(chunkIndex: number): string {
  return `range:${chunkIndex}`
}

function omezarrRequestKey(
  levelIndex: number,
  texOrigin: Shape3,
  texDims: Shape3,
): string {
  return `zarr:${levelIndex}:${texOrigin.join(',')}:${texDims.join(',')}`
}

async function fetchOmezarrRegion(
  level: OmezarrLevel,
  request: ChunkedVolumeFetch,
  signal?: AbortSignal,
  channelIndex = 0,
): Promise<Uint8Array> {
  const [x0, y0, z0] = request.texOrigin
  const [sx, sy, sz] = request.texDims
  const [nx, ny, nz] = level.shape
  const xStart = Math.max(0, x0)
  const yStart = Math.max(0, y0)
  const zStart = Math.max(0, z0)
  const xEnd = Math.min(nx, x0 + sx)
  const yEnd = Math.min(ny, y0 + sy)
  const zEnd = Math.min(nz, z0 + sz)
  const expectedBytes = sx * sy * sz * request.bytesPerVoxel
  if (xStart >= xEnd || yStart >= yEnd || zStart >= zEnd) {
    return new Uint8Array(expectedBytes)
  }
  const clippedX = xEnd - xStart
  const clippedY = yEnd - yStart
  const clippedZ = zEnd - zStart
  const selection = buildZarrRegionSelection(
    level.axes,
    [xStart, yStart, zStart],
    [clippedX, clippedY, clippedZ],
    channelIndex,
  )

  const view = await zarr.get(level.array, selection, { signal })
  const bytes = bytesFromZarrView(view, level.axes)
  const clippedBytes =
    clippedX * clippedY * clippedZ * request.bytesPerVoxel
  if (bytes.byteLength !== clippedBytes) {
    throw new Error(
      `OME-Zarr L${level.level} region ${request.texOrigin.join(',')} returned ${bytes.byteLength}B, expected ${clippedBytes}B`,
    )
  }
  if (clippedBytes === expectedBytes) return bytes

  const padded = new Uint8Array(expectedBytes)
  const xOffset = xStart - x0
  const yOffset = yStart - y0
  const zOffset = zStart - z0
  const rowBytes = clippedX * request.bytesPerVoxel
  for (let z = 0; z < clippedZ; z++) {
    for (let y = 0; y < clippedY; y++) {
      const sourceOffset = (z * clippedY + y) * rowBytes
      const targetOffset =
        (((z + zOffset) * sy + y + yOffset) * sx + xOffset) *
        request.bytesPerVoxel
      padded.set(bytes.subarray(sourceOffset, sourceOffset + rowBytes), targetOffset)
    }
  }
  return padded
}

async function fetchOmezarrRgbPlanes(
  level: OmezarrLevel,
  request: ChunkedVolumeFetch,
  signal?: AbortSignal,
): Promise<[Uint8Array, Uint8Array, Uint8Array]> {
  const planeRequest: ChunkedVolumeFetch = { ...request, bytesPerVoxel: 1 }
  const [r, g, b] = await Promise.all([
    fetchOmezarrRegion(level, planeRequest, signal, 0),
    fetchOmezarrRegion(level, planeRequest, signal, 1),
    fetchOmezarrRegion(level, planeRequest, signal, 2),
  ])
  return [r, g, b]
}

function mosaicRequestKey(
  level: number,
  origin: Shape3,
  dims: Shape3,
): string {
  return `mosaic:${level}:${origin.join(',')}:${dims.join(',')}`
}

async function fetchMosaicRegion(
  level: OmezarrMosaicLevel,
  origin: Shape3,
  dims: Shape3,
  bytesPerVoxel: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const fetched = await Promise.all(
    level.blocks.map(async (block): Promise<FetchedMosaicBlock | null> => {
      const window = mosaicSamplingWindow(
        block.voxelOrigin,
        block.shape,
        origin,
        dims,
      )
      if (!window) return null
      const bytes = await fetchOmezarrRegion(
        block.level,
        {
          levelIndex: block.level.level,
          texOrigin: window.sourceOrigin,
          texDims: window.sourceDims,
          bytesPerVoxel,
        },
        signal,
      )
      return {
        voxelOrigin: block.voxelOrigin,
        shape: block.shape,
        ...window,
        bytes,
      }
    }),
  )
  return compositeMosaicBlocks(
    origin,
    dims,
    bytesPerVoxel,
    fetched.filter((block): block is FetchedMosaicBlock => block !== null),
  )
}

// startHudPolling publishes these counters once per frame. A cached slice can
// complete hundreds of reads between frames without touching the DOM.
async function trackRegionRead(
  source: OmezarrSource | OmezarrMosaicSource,
  key: string,
  read: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const currentStats = stats
  currentStats.requested.add(key)
  currentStats.activeReads++
  try {
    const bytes = await read()
    observeChunkForAutoWindow(source, bytes)
    currentStats.completed.add(key)
    currentStats.decodedBytes += bytes.byteLength
    return bytes
  } catch (error) {
    if (!isAbortError(error)) currentStats.failures++
    throw error
  } finally {
    currentStats.activeReads--
  }
}

function createMosaicPyramidSource(
  source: OmezarrMosaicSource,
  readSession: ZarrReadSession,
): RgbaPlaneChunkSource {
  const pyramid = createMosaicChunkedVolumeSource({
    datatypeCode: source.datatypeCode,
    levels: source.levels,
    signal: (requestSignal) =>
      requestSignal
        ? readSession.signalFor(requestSignal)
        : readSession.lifetimeSignal,
    concurrency: ZARR_REGION_CONCURRENCY,
    fetchRegion: async (level, request, signal) => {
      const key = mosaicRequestKey(
        level.level,
        request.texOrigin,
        request.texDims,
      )
      return trackRegionRead(source, key, () =>
        fetchMosaicRegion(
          level,
          request.texOrigin,
          request.texDims,
          request.bytesPerVoxel,
          signal,
        ),
      )
    },
  })
  return {
    ...pyramid,
    tileShapes: source.levels.map(({ blocks }) =>
      mosaicTileShape(blocks[0].level.chunkShape, blocks),
    ),
    sharedOverviewLevels: source.levels.map(({ blocks, shape }) => {
      // Every strip must span the same depth in a single native slab.
      let bytes = 0
      for (const { voxelOrigin, level } of blocks) {
        if (voxelOrigin[2] !== 0 || level.shape[2] !== shape[2] || level.chunkGrid[2] !== 1) {
          return false
        }
        const [nx, ny] = level.chunkGrid
        const [x, y, z] = level.chunkShape
        bytes += nx * ny * x * y * z * (source.numBitsPerVoxel / 8)
      }
      return bytes <= DECODED_CHUNK_CACHE_BYTES
    }),
  }
}

function createOmezarrPyramidSource(
  source: OmezarrSource,
  readSession: ZarrReadSession,
): RgbaPlaneChunkSource {
  const reads = new AbortableTaskPool(ZARR_REGION_CONCURRENCY)
  const runChunk = (
    request: ChunkedVolumeFetch,
    read: (level: OmezarrLevel, signal: AbortSignal) => Promise<Uint8Array>,
  ): Promise<Uint8Array> => {
    const signal = request.signal
      ? readSession.signalFor(request.signal)
      : readSession.lifetimeSignal
    return readRegion(reads, request, signal, async () => {
      const level = source.levels[request.levelIndex]
      if (!level) {
        throw new Error(
          `OME-Zarr pyramid level ${request.levelIndex} is missing`,
        )
      }
      const key = omezarrRequestKey(
        request.levelIndex,
        request.texOrigin,
        request.texDims,
      )
      return trackRegionRead(source, key, () => read(level, signal))
    })
  }
  return {
    datatypeCode: source.datatypeCode,
    tileShapes: source.levels.map((level) => level.chunkShape),
    levels: source.levels.map((level) => ({
      level: level.level,
      shape: level.shape,
      spacing: level.spacing,
    })),
    fetchChunk: (request) =>
      runChunk(request, async (level, signal) => {
        if (source.colorModel === 'rgb') {
          const [r, g, b] = await fetchOmezarrRgbPlanes(level, request, signal)
          return rgbPlanesToLuminance(r, g, b)
        }
        if (source.colorModel === 'gray' && level.nativeAxial && request.texDims[2] === 1) {
          const pixels = await source.decodedCache.neighbours.read(level.array, request, signal)
          if (pixels) return pixels
        }
        return fetchOmezarrRegion(level, request, signal)
      }),
    ...(source.colorModel === 'rgb'
      ? {
          fetchRgbaChunk: (request: ChunkedVolumeFetch) =>
            runChunk(request, async (level, signal) => {
              const [r, g, b] = await fetchOmezarrRgbPlanes(level, request, signal)
              return rgbPlanesToRgba(r, g, b)
            }),
        }
      : source.colorModel === 'label' && source.labelLut
        ? {
            fetchRgbaChunk: (request: ChunkedVolumeFetch) =>
              runChunk(request, async (level, signal) => {
                const raw = await fetchOmezarrRegion(
                  level,
                  { ...request, bytesPerVoxel: source.numBitsPerVoxel / 8 },
                  signal,
                )
                const ids =
                  source.dtype === 'uint16'
                    ? new Uint16Array(
                        raw.buffer,
                        raw.byteOffset,
                        raw.byteLength / 2,
                      )
                    : raw
                return labelIdsToRgba(ids, source.labelLut!)
              }),
          }
        : {}),
  }
}

function createOmezarrRenderCropVolume(
  source: OmezarrSource,
  geometry: ExportGeometry,
  readSession: ZarrReadSession,
): { volume: NVImage; plan: ChunkPlan } {
  const level = geometry.level
  if (!level) throw new Error('The 3D render crop level is unavailable')
  const grid = renderCropGrid(
    geometry.shape,
    STREAMING_CHUNK_EDGE,
    STREAMING_CHUNK_HALO,
  )
  const plan = chunkVolumeGrid(
    geometry.shape,
    grid,
    STREAMING_CHUNK_EDGE,
    STREAMING_CHUNK_HALO,
  )
  const win = parseWindow(source.defaultWindow)
  const volume = createStreamingNVImage({
    id: `${source.name} current FOV L${level.level}`,
    url:
      `client-zarr-crop://${source.id}/L${level.level}` +
      `/${geometry.origin.join(',')}/${geometry.shape.join(',')}` +
      `?cm=${encodeURIComponent(els.colormap.value)}` +
      `&w=${win.min}-${win.max}`,
    shape: geometry.shape,
    spacing: geometry.spacing,
    datatypeCode: source.datatypeCode,
    calMin: win.min,
    calMax: win.max,
    colormap: els.colormap.value,
  })
  volume.chunkSource = async (request) => {
    const signal = readSession.signalFor(request.signal)
    const texOrigin = absoluteCropOrigin(
      geometry.origin,
      request.desc.texOrigin,
    )
    const texDims = request.desc.texDims
    const key = omezarrRequestKey(level.level, texOrigin, texDims)
    const currentStats = stats
    currentStats.requested.add(key)
    currentStats.activeReads++
    syncTileLoadingIndicator()
    renderHud()
    try {
      const fetchRequest: ChunkedVolumeFetch = {
        levelIndex: level.level,
        texOrigin,
        texDims,
        bytesPerVoxel: request.bytesPerVoxel,
      }
      const bytes =
        source.colorModel === 'rgb'
          ? rgbPlanesToLuminance(
              ...(await fetchOmezarrRgbPlanes(level, fetchRequest, signal)),
            )
          : await fetchOmezarrRegion(level, fetchRequest, signal)
      observeChunkForAutoWindow(source, bytes)
      currentStats.completed.add(key)
      currentStats.decodedBytes += bytes.byteLength
      renderHud()
      return bytes
    } catch (error) {
      if (!isAbortError(error)) {
        currentStats.failures++
        renderHud()
      }
      throw error
    } finally {
      currentStats.activeReads = Math.max(0, currentStats.activeReads - 1)
      syncTileLoadingIndicator()
    }
  }
  volume.chunkPlan = plan
  volume.chunkExplode = { enabled: false }
  return { volume, plan }
}

async function readOmezarrGeometry(
  source: OmezarrSource,
  geometry: ExportGeometry,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const level = geometry.level
  if (!level) throw new Error('The OME-Zarr export level is unavailable')
  if (source.colorModel === 'rgb') {
    const [r, g, b] = await fetchOmezarrRgbPlanes(
      level,
      {
        levelIndex: level.level,
        texOrigin: geometry.origin,
        texDims: geometry.shape,
        bytesPerVoxel: 1,
      },
      signal,
    )
    const rgb24 = rgbPlanesToRgb24(r, g, b)
    const expectedBytes = geometryByteLength(source, geometry)
    if (rgb24.byteLength !== expectedBytes) {
      throw new Error(
        `OME-Zarr L${level.level} returned ${formatBytes(rgb24.byteLength)}, expected ${formatBytes(expectedBytes)}`,
      )
    }
    return rgb24
  }
  const selection = buildZarrRegionSelection(
    level.axes,
    geometry.origin,
    geometry.shape,
    0,
  )
  const view = await zarr.get(level.array, selection, { signal })
  const bytes = bytesFromZarrView(view, level.axes)
  const expectedBytes = geometryByteLength(source, geometry)
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `OME-Zarr L${level.level} returned ${formatBytes(bytes.byteLength)}, expected ${formatBytes(expectedBytes)}`,
    )
  }
  return bytes.slice()
}

async function readMosaicGeometry(
  source: OmezarrMosaicSource,
  geometry: ExportGeometry,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const levelIndex = geometry.level?.level ?? source.baseLevel
  const level = source.levels[levelIndex]
  if (!level) {
    throw new Error(`Translated mosaic level ${levelIndex} is unavailable`)
  }
  return fetchMosaicRegion(
    level,
    geometry.origin,
    geometry.shape,
    source.numBitsPerVoxel / 8,
    signal,
  )
}

async function readWholeRangeSource(
  source: RangeSource,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const output = new Uint8Array(
    source.shape[0] * source.shape[1] * source.shape[2],
  )
  const plan = createChunkPlan(source)
  const sliceStride = source.shape[0] * source.shape[1]
  let completedBytes = 0
  for (let chunkIndex = 0; chunkIndex < plan.chunks.length; chunkIndex++) {
    if (signal.aborted) throw signal.reason
    const chunk = plan.chunks[chunkIndex]
    if (!chunk) continue
    showNiftiProgress(
      `Fetching chunk ${chunkIndex + 1} of ${plan.chunks.length}…`,
      chunkIndex / plan.chunks.length,
    )
    const bytes = await fetchByteRange(
      source.dataUrl,
      chunkIndex * source.chunkBytes,
      source.chunkBytes,
      signal,
    )
    const [originX, originY, originZ] = chunk.texOrigin
    const [sizeX, sizeY, sizeZ] = chunk.texDims
    for (let z = 0; z < sizeZ; z++) {
      for (let y = 0; y < sizeY; y++) {
        const sourceOffset = (z * sizeY + y) * sizeX
        const destinationOffset =
          (originZ + z) * sliceStride +
          (originY + y) * source.shape[0] +
          originX
        output.set(
          bytes.subarray(sourceOffset, sourceOffset + sizeX),
          destinationOffset,
        )
      }
    }
    completedBytes += bytes.byteLength
    showNiftiProgress(
      `Fetching chunk ${chunkIndex + 1} of ${plan.chunks.length}` +
        ` · ${formatBytes(completedBytes)} of ${formatBytes(output.byteLength)}`,
      completedBytes / output.byteLength,
    )
  }
  return output
}

function niftiFilename(source: LoadedSource, geometry: ExportGeometry): string {
  const layerName = activeStainLayer()?.name
  const sourceName =
    layerName ?? (source.kind === 'omezarr-mosaic'
      ? `omezarr-mosaic-${source.levels[0]?.blocks.length ?? 0}-stores`
      : source.id)
  const cleanId = sourceName
    .replace(/\.ome\.zarr$/i, '')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
    .replace(/-+$/g, '')
  const levelSuffix =
    geometry.levelIndex !== null ? `-L${geometry.levelIndex}` : ''
  return `${cleanId || 'volume'}${levelSuffix}-fov.nii`
}

function downloadBuffer(buffer: ArrayBuffer, filename: string): void {
  const url = URL.createObjectURL(
    new Blob([buffer], { type: 'application/octet-stream' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

interface WritableNiftiFile {
  write(
    data: Uint8Array | { type: 'write'; position: number; data: Uint8Array },
  ): Promise<void>
  truncate(size: number): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

interface NiftiFileHandle {
  createWritable(): Promise<WritableNiftiFile>
}

interface NiftiPickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{
      description: string
      accept: Record<string, string[]>
    }>
  }) => Promise<NiftiFileHandle>
}

function niftiHeader(
  source: LoadedSource,
  geometry: ExportGeometry,
): Uint8Array {
  const win = parseWindow(source.defaultWindow)
  const format = exportNiftiFormat(source)
  const slope = source.intensityScale?.slope
  const inter = source.intensityScale?.intercept ?? 0
  const calMin = slope !== undefined ? win.min * slope + inter : win.min
  const calMax = slope !== undefined ? win.max * slope + inter : win.max
  const affineOrigin = geometry.origin.map(
    (value, axis) =>
      geometry.worldOrigin[axis] + value * geometry.spacing[axis],
  ) as Shape3
  return createNiftiHeader({
    shape: geometry.shape,
    spacing: geometry.spacing,
    affineOrigin,
    datatypeCode: format.datatypeCode,
    numBitsPerVoxel: format.numBitsPerVoxel,
    calMin,
    calMax,
    sclSlope: slope,
    sclInter: slope !== undefined ? inter : undefined,
    description: `ZARRo ${activeStainLayer()?.name ?? source.name}`,
  })
}

async function saveInMemoryNifti(
  source: LoadedSource,
  geometry: ExportGeometry,
  imageBytes: Uint8Array,
  filename: string,
): Promise<void> {
  const expectedBytes = geometryByteLength(source, geometry)
  if (imageBytes.byteLength !== expectedBytes) {
    throw new Error(
      `NIfTI payload size mismatch: got ${formatBytes(imageBytes.byteLength)}, expected ${formatBytes(expectedBytes)}`,
    )
  }
  const header = niftiHeader(source, geometry)
  const nifti = new Uint8Array(header.byteLength + imageBytes.byteLength)
  nifti.set(header)
  nifti.set(imageBytes, header.byteLength)
  downloadBuffer(nifti.buffer as ArrayBuffer, filename)
}

async function pickWritableFile(filename: string): Promise<WritableNiftiFile> {
  const picker = (window as NiftiPickerWindow).showSaveFilePicker
  if (!picker) {
    throw new Error(
      'This export is too large for memory and needs a browser with Save File Picker support',
    )
  }
  const handle = await picker.call(window, {
    suggestedName: filename,
    types: [
      {
        description: 'NIfTI volume',
        accept: { 'application/octet-stream': ['.nii'] },
      },
    ],
  })
  return handle.createWritable()
}

async function streamUniformOmezarr(
  source: OmezarrSource | OmezarrMosaicSource,
  geometry: ExportGeometry,
  filename: string,
  signal: AbortSignal,
): Promise<void> {
  const level = geometry.level
  if (!level) throw new Error('The OME-Zarr export level is unavailable')
  const writable = await pickWritableFile(filename)
  try {
    const header = niftiHeader(source, geometry)
    const totalBytes = header.byteLength + geometryByteLength(source, geometry)
    showNiftiProgress('Preparing destination file…', 0)
    await writable.truncate(totalBytes)
    await writable.write({ type: 'write', position: 0, data: header })
    const bytesPerVoxel = exportNiftiFormat(source).numBitsPerVoxel / 8
    await streamNiftiTiles({
      shape: geometry.shape,
      bytesPerVoxel,
      headerBytes: header.byteLength,
      signal,
      fetchTile: async (tile) => {
        const tileGeometry: ExportGeometry = {
          shape: tile.shape,
          spacing: geometry.spacing,
          origin: [
            geometry.origin[0] + tile.origin[0],
            geometry.origin[1] + tile.origin[1],
            geometry.origin[2] + tile.origin[2],
          ],
          level,
          levelIndex: geometry.levelIndex,
          worldOrigin: geometry.worldOrigin,
        }
        return source.kind === 'omezarr-mosaic'
          ? readMosaicGeometry(source, tileGeometry, signal)
          : readOmezarrGeometry(source, tileGeometry, signal)
      },
      write: (position, data) =>
        writable.write({ type: 'write', position, data }),
      onProgress: renderNiftiStreamProgress,
    })
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('The export was cancelled', 'AbortError')
    }
    showNiftiProgress(`Finalizing ${filename}…`, 1)
    await writable.close()
  } catch (error) {
    try {
      await writable.abort(error)
    } catch {
      // Preserve the fetch/write failure that caused the export to abort.
    }
    throw error
  }
}

async function downloadNifti(): Promise<void> {
  const source = activeSource
  if (!source || downloadInProgress) return
  const bytes = exportByteLength(source)
  const exportController = new AbortController()
  activeNiftiExportController = exportController
  niftiProgressStartedAt = performance.now()
  niftiProgressLastRenderedAt = 0
  downloadInProgress = true
  showNiftiProgress('Preparing export…', null)
  syncDownloadControl()
  try {
    // Source stores may retain the viewer load session as their default
    // request signal. Export reads must outlive normal viewer LOD renewals.
    const exportSignal = exportController.signal
    const geometry = selectedExportGeometry(source)
    const filename = niftiFilename(source, geometry)
    const streamsToSelectedFile =
      source.kind !== 'synthetic' && bytes > MAX_IN_MEMORY_NIFTI_BYTES
    if (streamsToSelectedFile) {
      showNiftiProgress('Choose where to save the NIfTI file…', null)
      await streamUniformOmezarr(source, geometry, filename, exportSignal)
    } else {
      showNiftiProgress(
        `Fetching ${geometry.levelIndex !== null ? `L${geometry.levelIndex} ` : ''}voxels…`,
        null,
      )
      const imageBytes =
        source.kind === 'omezarr-mosaic'
          ? await readMosaicGeometry(source, geometry, exportSignal)
          : source.kind === 'omezarr'
          ? await readOmezarrGeometry(source, geometry, exportSignal)
          : await readWholeRangeSource(source, exportSignal)
      if (exportSignal.aborted) throw exportSignal.reason
      showNiftiProgress('Writing NIfTI file…', null)
      await saveInMemoryNifti(source, geometry, imageBytes, filename)
    }
    status(
      streamsToSelectedFile
        ? `Saved ${filename}`
        : `Download started: ${filename}`,
    )
  } catch (error) {
    const cancelled =
      error instanceof DOMException && error.name === 'AbortError'
    if (cancelled) status('Download cancelled')
    else status(`Download failed: ${errorText(error)}`, { error: true })
  } finally {
    downloadInProgress = false
    activeNiftiExportController = null
    syncDownloadControl()
  }
}

function createStreamingVolume(source: RangeSource): NVImage {
  const win = parseWindow(source.defaultWindow)
  const vol = createStreamingNVImage({
    id: source.name,
    url:
      `client-chunk://${source.id}` +
      `?source=${source.kind}` +
      `&cm=${encodeURIComponent(els.colormap.value)}` +
      `&w=${win.min}-${win.max}` +
      '&chunks=joined',
    shape: source.shape,
    spacing: source.spacing,
    datatypeCode: source.datatypeCode,
    calMin: win.min,
    calMax: win.max,
    colormap: els.colormap.value,
  })
  vol.chunkSource = createRangeChunkSource(source)
  vol.chunkPlan = chunkPlan ?? undefined
  vol.chunkExplode = { enabled: false }
  return vol
}

function renderChunkStrip(): void {
  const source = activeSource
  if (!source) return
  const plan = currentPlan()
  const gridDims = plan?.gridDims ?? source.chunkGrid
  const chunkCount = plan?.chunks.length ?? source.chunkCount
  const columns = Math.min(16, Math.max(4, gridDims[0] * gridDims[1]))
  els.chunkStrip.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`
  const nodes: HTMLSpanElement[] = []
  for (let i = 0; i < chunkCount; i++) {
    const span = document.createElement('span')
    const requestKey = planRequestKey(source, plan, i)
    if (requestKey && stats.completed.has(requestKey)) span.className = 'hit'
    nodes.push(span)
  }
  els.chunkStrip.replaceChildren(...nodes)
}

function currentPlan(): ChunkPlan | null {
  return chunkedVolume?.currentPlan ?? chunkPlan
}

function planRequestKey(
  source: LoadedSource,
  plan: ChunkPlan | null,
  chunkIndex: number,
): string | null {
  if (source.kind === 'synthetic') return rangeRequestKey(chunkIndex)
  const chunk = plan?.chunks[chunkIndex]
  if (!chunk) return null
  if (source.kind === 'omezarr-mosaic') {
    return mosaicRequestKey(
      chunk.sourceLevel ?? 0,
      chunk.texOrigin,
      chunk.texDims,
    )
  }
  const cropGeometry = renderCropGeometry
  const cropLevel = cropGeometry?.level
  if (cropLevel) {
    return omezarrRequestKey(
      cropLevel.level,
      absoluteCropOrigin(cropGeometry.origin, chunk.texOrigin),
      chunk.texDims,
    )
  }
  return omezarrRequestKey(
    chunk.sourceLevel ?? 0,
    chunk.texOrigin,
    chunk.texDims,
  )
}

function requestCountsForPlan(
  source: LoadedSource,
  plan: ChunkPlan | null,
): { requested: number; completed: number } {
  const count = plan?.chunks.length ?? source.chunkCount
  let requested = 0
  let completed = 0
  for (let index = 0; index < count; index++) {
    const key = planRequestKey(source, plan, index)
    if (!key) continue
    if (stats.requested.has(key)) requested++
    if (stats.completed.has(key)) completed++
  }
  return { requested, completed }
}

function lodCounts(plan: ChunkPlan | null): Array<[number, number]> {
  if (!plan) return []
  const cropLevel = renderCropGeometry?.level
  if (cropLevel) return [[cropLevel.level, plan.chunks.length]]
  if (!plan.levelDims) return []
  const counts = new Map<number, number>()
  for (const chunk of plan.chunks) {
    const level = chunk.sourceLevel ?? 0
    counts.set(level, (counts.get(level) ?? 0) + 1)
  }
  return [...counts.entries()].sort(([left], [right]) => left - right)
}

function lodSummary(plan: ChunkPlan | null): string {
  return lodCounts(plan)
    .map(([level, count]) => `L${level}: ${count}`)
    .join(', ')
}

function visibleFovLevels(plan: ChunkPlan | null): number[] {
  if (!plan) return []
  const cropLevel = renderCropGeometry?.level
  if (cropLevel) return [cropLevel.level]
  const bounds = currentVisibleFovBounds(plan.volumeDims)
  const levels = new Set<number>()
  for (const chunk of plan.chunks) {
    const intersects = bounds.some((box) =>
      chunk.voxelOrigin.every(
        (origin, axis) =>
          origin < box.max[axis] &&
          origin + chunk.voxelDims[axis] > box.min[axis],
      ),
    )
    if (intersects) levels.add(chunk.sourceLevel ?? 0)
  }
  return [...levels].sort((left, right) => left - right)
}

function setActiveLodLoading(target?: number): void {
  if (currentSourceKind() !== 'omezarr') return
  els.activeLevel.value =
    typeof target === 'number' ? `target L${target}...` : 'loading...'
  els.activeLevel.title =
    typeof target === 'number'
      ? `Preparing a mixed-resolution plan with L${target} as its finest level`
      : 'Reading the OME-Zarr pyramid and preparing its GPU brick plan'
  els.activeLevel.removeAttribute('data-levels')
  els.activeLevel.removeAttribute('data-fov-levels')
  els.activeLevel.removeAttribute('data-requested-level')
  els.activeLevel.removeAttribute('data-delivered-level')
}

function setVisibleLevel(
  level: number | null,
  label = level === null ? '' : `L${level}`,
  requestedLevel: number | null = null,
): void {
  els.visibleLevel.hidden = level === null || !els.showScaleBar.checked
  els.visibleLevel.value = label
  els.visibleLevel.title =
    level === null
      ? ''
      : requestedLevel !== null && requestedLevel !== level
        ? `Finest Zarr level currently visible: L${level}; camera requested L${requestedLevel}`
        : `Finest Zarr level currently visible: L${level}`
  syncScaleIndicatorVisibility()
}

function syncActiveLodIndicator(plan: ChunkPlan | null): void {
  if (
    activeSource?.kind !== 'omezarr' &&
    activeSource?.kind !== 'omezarr-mosaic'
  ) {
    els.activeLevel.value = ''
    els.activeLevel.removeAttribute('data-levels')
    els.activeLevel.removeAttribute('data-fov-levels')
    els.activeLevel.removeAttribute('data-requested-level')
    els.activeLevel.removeAttribute('data-delivered-level')
    setVisibleLevel(null)
    return
  }
  const counts = lodCounts(plan)
  if (counts.length === 0) {
    if (nvSlideLayoutActive()) {
      const activeLevel = currentDetailLevel ?? activeSource.baseLevel
      if (activeLevel !== null && activeLevel !== undefined) {
        const display = lodDeliveryDisplay(
          currentDetailLevel,
          [activeLevel],
          [],
        )
        els.activeLevel.value = display.visibleLabel
        els.activeLevel.dataset.levels = String(activeLevel)
        els.activeLevel.dataset.fovLevels = String(activeLevel)
        if (currentDetailLevel === null) {
          els.activeLevel.removeAttribute('data-requested-level')
        } else {
          els.activeLevel.dataset.requestedLevel = String(currentDetailLevel)
        }
        els.activeLevel.dataset.deliveredLevel = String(activeLevel)
        els.activeLevel.title = `Active OME-Zarr pyramid level: L${activeLevel}`
        setVisibleLevel(activeLevel, `L${activeLevel}`, currentDetailLevel)
        return
      }
    }
    setActiveLodLoading(currentDetailLevel ?? undefined)
    return
  }
  const levels = counts.map(([level]) => level)
  const fovLevels = visibleFovLevels(plan)
  const contextLevels = levels.filter((level) => !fovLevels.includes(level))
  const fovLabel = fovLevels.map((level) => `L${level}`).join(' · ')
  const display = lodDeliveryDisplay(
    currentDetailLevel,
    fovLevels,
    contextLevels,
  )
  els.activeLevel.value = display.visibleLabel
  els.activeLevel.dataset.levels = levels.join(',')
  els.activeLevel.dataset.fovLevels = fovLevels.join(',')
  if (currentDetailLevel === null) {
    els.activeLevel.removeAttribute('data-requested-level')
  } else {
    els.activeLevel.dataset.requestedLevel = String(currentDetailLevel)
  }
  if (display.deliveredLevel === null) {
    els.activeLevel.removeAttribute('data-delivered-level')
  } else {
    els.activeLevel.dataset.deliveredLevel = String(display.deliveredLevel)
  }
  setVisibleLevel(
    display.deliveredLevel,
    display.visibleLabel,
    currentDetailLevel,
  )
  const sourceDetail =
    activeSource.kind === 'omezarr-mosaic'
      ? ` Composite of ${activeSource.levels[0]?.blocks.length ?? 0} translated stores.`
      : ''
  els.activeLevel.title = `Visible FOV: ${fovLabel}.${sourceDetail} Whole plan: ${counts
    .map(([level, count]) => `L${level}: ${count} bricks`)
    .join(', ')}`
}

function httpSummary(): string {
  const metadata =
    stats.metadataHits > 0 ? `${stats.metadataHits} metadata` : ''
  if (stats.rangeHits > 0) {
    const summary = [metadata, `${stats.rangeHits} range 206`]
      .filter(Boolean)
      .join(' + ')
    return `<span class="ok">${summary}</span>`
  }
  if (stats.chunkObjectHits > 0) {
    const summary = [metadata, `${stats.chunkObjectHits} chunk objects`]
      .filter(Boolean)
      .join(' + ')
    return `<span class="ok">${summary}</span>`
  }
  if (stats.fullFileFallbacks > 0) {
    return `<span class="warn">${stats.fullFileFallbacks} full-file 200</span>`
  }
  if (stats.metadataHits > 0) {
    return `<span class="ok">${metadata}</span>`
  }
  return '<span class="warn">pending</span>'
}

function renderHud(): void {
  const source = activeSource
  if (!source) return
  if (els.hud.hidden) return
  renderChunkStrip()
  const plan = currentPlan()
  const gridDims = plan?.gridDims ?? source.chunkGrid
  const planChunkShape = plan ? chunkShapeFromPlan(plan) : source.chunkShape
  const chunkCount = plan?.chunks.length ?? source.chunkCount
  const planCounts = requestCountsForPlan(source, plan)
  const lods = lodSummary(plan)
  const nativeRow =
    source.kind === 'omezarr'
      ? `<div class="row"><span class="key">base chunks</span><span>L${source.baseLevel}: ${source.chunkGrid.join(' x ')} @ ${source.chunkShape.join(' x ')}</span></div>`
      : source.kind === 'omezarr-mosaic'
        ? `<div class="row"><span class="key">translated stores</span><span>${source.levels[0]?.blocks.length ?? 0} stores · world origin ${source.worldOrigin.join(', ')} mm</span></div>`
      : ''
  const stream = nv?.chunkStreamStats()
  const decodedCache =
    source.kind === 'synthetic' ? null : source.decodedCache
  const failures =
    stats.failures > 0
      ? `<span class="bad">${stats.failures}</span>`
      : '<span class="ok">0</span>'
  els.hud.innerHTML = `
    <div class="title">${html(source.name)}</div>
    <div class="row"><span class="key">source</span><span>${html(source.sourceUrl)}</span></div>
    <div class="row"><span class="key">shape</span><span>${source.shape.join(' x ')} ${source.dtype}</span></div>
    <div class="row"><span class="key">viewer chunks</span><span>${gridDims.join(' x ')} @ ${planChunkShape.join(' x ')}</span></div>
    ${lods ? `<div class="row"><span class="key">active LODs</span><span>${lods}</span></div>` : ''}
    ${nativeRow}
    <div class="row"><span class="key">transport</span><span>${html(source.transportLabel)}</span></div>
    <div class="row"><span class="key">HTTP</span><span>${httpSummary()}</span></div>
    <div class="row"><span class="key">requested</span><span>${planCounts.requested} / ${chunkCount}</span></div>
    <div class="row"><span class="key">completed</span><span>${planCounts.completed} / ${chunkCount}</span></div>
    <div class="row"><span class="key">wire</span><span>${formatBytes(stats.wireBytes)}</span></div>
    <div class="row"><span class="key">decoded</span><span>${formatBytes(stats.decodedBytes)}</span></div>
    <div class="row"><span class="key">byte cache</span><span>${stats.cacheHits} hits, ${formatBytes(stats.cacheBytes)}</span></div>
    ${decodedCache ? `<div class="row"><span class="key">decoded cache</span><span>${decodedCache.hits} hits / ${decodedCache.misses} misses, ${formatBytes(decodedCache.byteLength)}</span></div>` : ''}
    <div class="row"><span class="key">resident</span><span>${stream ? `${stream.resident} resident, ${stream.pending} pending, ${stream.inFlight} in flight` : 'pending'}</span></div>
    <div class="row"><span class="key">failures</span><span>${failures}</span></div>
    <div class="row"><span class="key">last requests</span><span>${html(stats.lastRequests.join(' | ') || 'none')}</span></div>
  `
}

function syncStatsVisibility(): void {
  const isVisible = els.showStats.checked
  els.hud.hidden = !isVisible
  els.hud.setAttribute('aria-hidden', String(!isVisible))
  els.chunkStrip.hidden = !isVisible
  els.chunkStrip.setAttribute('aria-hidden', String(!isVisible))
  if (isVisible) renderHud()
}

function syncScaleIndicatorVisibility(): void {
  els.scaleIndicators.hidden =
    nvSlideLayoutActive() ||
    !els.showScaleBar.checked ||
    !nv ||
    nv.volumes.length === 0
  els.visibleLevel.hidden =
    els.scaleIndicators.hidden || els.visibleLevel.value.length === 0
}

function syncTileLoadingIndicator(): void {
  const stream = nv?.chunkStreamStats()
  const inFlight = Math.max(stream?.inFlight ?? 0, stats.activeReads)
  els.canvas.dataset.streamResident = String(stream?.resident ?? 0)
  els.canvas.dataset.streamPending = String(stream?.pending ?? 0)
  els.canvas.dataset.streamInFlight = String(inFlight)
  const count = loadingTileCount(stream?.pending, inFlight)
  if (count !== displayedLoadingTiles) {
    displayedLoadingTiles = count
    els.status.dataset.tilesLoading = String(count)
    if (count > 0) {
      status(`Streaming ${count} tile${count === 1 ? '' : 's'}…`, {
        progress: null,
        background: true,
      })
    } else {
      status(settledStatus.message, {
        error: settledStatus.error,
        background: true,
      })
    }
  }
  syncScaleIndicatorVisibility()
}

function syncScaleBarVisibility(): void {
  if (nv) {
    nv.isRulerVisible = els.showScaleBar.checked
    nv.drawScene()
  }
  externalSlideController?.setScaleBarVisible(els.showScaleBar.checked)
  els.visibleLevel.hidden =
    !els.showScaleBar.checked || els.visibleLevel.value.length === 0
  syncScaleIndicatorVisibility()
  syncTileLoadingIndicator()
  syncNvSlideView()
}

function activePyramidShapes(
  source: LoadedSource | null = activeSource,
): readonly Shape3[] {
  if (source?.kind === 'omezarr' || source?.kind === 'omezarr-mosaic') {
    return source.levels.map((level) => level.shape)
  }
  return []
}

function syncBudgetPlanOptions(
  source: LoadedSource | null = activeSource,
): void {
  const shapes = activePyramidShapes(source)
  for (const option of els.budgetPlan.options) {
    if (!isSlicesBudgetPlan(option.value)) continue
    const check = evaluateSlicesPlanEligibility(option.value, shapes)
    option.disabled = shapes.length > 0 && !check.eligible
    option.title = check.reason
  }
  const resolved = resolveEffectiveBudgetPlan(wantedBudgetPlan, shapes)
  effectiveBudgetPlan = resolved.planId
  els.budgetPlan.value = effectiveBudgetPlan
  els.budgetPlan.title = resolved.refusal
}

function applyRenderModeToNv(): void {
  const shapes = activePyramidShapes()
  const isScalar = !isDirectColorModel(activeSource?.colorModel)
  const isWholeVolume =
    Boolean(renderCropGeometry) ||
    Boolean(activeEmVolumeName) ||
    activeSource?.kind === 'synthetic' ||
    (activeSource === null && (nv?.volumes.length ?? 0) > 0)
  const support = cinematicRenderSupport({
    isScalar,
    isWholeVolume,
    effectivePlanId: effectiveBudgetPlan,
    levelShapes: shapes,
  })
  for (const option of els.renderMode.options) {
    if (isRenderModeId(option.value) && isCinematicRenderMode(option.value)) {
      option.disabled = !support.supported
      option.title = support.reason
    }
  }
  const chosenMode: RenderModeId =
    isCinematicRenderMode(wantedRenderMode) && !support.supported
      ? 'volume'
      : wantedRenderMode
  els.renderMode.value = chosenMode
  els.renderMode.title = support.reason
  if (!nv) return
  const targetMode = volumeRenderModeFor(chosenMode)
  if (isCinematicRenderMode(chosenMode)) {
    const deferred = isDeferredCinematicLighting(chosenMode)
    if (nv.volumeCinematic.isDeferredLighting !== deferred) {
      nv.volumeCinematic = { isDeferredLighting: deferred }
    }
  }
  nv.volumeRenderMode = targetMode
  els.canvas.dataset.renderMode = chosenMode
  els.canvas.dataset.budgetPlan = effectiveBudgetPlan
}

async function applyBudgetPlanControl(): Promise<void> {
  const selected = els.budgetPlan.value
  wantedBudgetPlan = isBudgetPlanPresetId(selected)
    ? selected
    : DEFAULT_BUDGET_PLAN_ID
  syncBudgetPlanOptions()
  const leavingNvSlide =
    isSlicesBudgetPlan(effectiveBudgetPlan) && nvSlideLayoutActive()
  if (leavingNvSlide) {
    els.layout.value = String(LAYOUT_PRESET.EQUAL_SLICES_RENDER)
    applyLayout()
    await ensureNiivueVolumesForCurrentLayout()
  }
  const spec = budgetPlanSpec(effectiveBudgetPlan, currentDetailBudgetBytes())
  const mountedRuntimes = [...stainLayerRuntimes.values()].filter(
    (runtime): runtime is StainLayerRuntime & { chunkedVolume: NVChunkedVolume } =>
      runtime.chunkedVolume !== null,
  )
  if (!leavingNvSlide && mountedRuntimes.length > 0) {
    for (const runtime of mountedRuntimes) {
      await runtime.chunkedVolume.setBudgetPlan(spec)
    }
    const active = activeStainRuntime()
    if (active?.chunkedVolume) {
      chunkPlan = active.chunkedVolume.currentPlan
      syncActiveLodIndicator(chunkPlan)
    }
  } else if (!leavingNvSlide && chunkedVolume) {
    await chunkedVolume.setBudgetPlan(spec)
    chunkPlan = chunkedVolume.currentPlan
    syncActiveLodIndicator(chunkPlan)
  }
  applyRenderModeToNv()
  if (!nvSlideLayoutActive()) nv?.drawScene()
}

async function applyRenderModeControl(): Promise<void> {
  const selected = els.renderMode.value
  wantedRenderMode = isRenderModeId(selected)
    ? selected
    : DEFAULT_RENDER_MODE_ID
  if (isCinematicRenderMode(wantedRenderMode)) {
    const support = cinematicRenderSupport({
      isScalar: !isDirectColorModel(activeSource?.colorModel),
      isWholeVolume: Boolean(renderCropGeometry) || Boolean(activeEmVolumeName),
      effectivePlanId: effectiveBudgetPlan,
      levelShapes: activePyramidShapes(),
    })
    if (support.supported && support.autoUpgradePlan) {
      wantedBudgetPlan = support.autoUpgradePlan
      els.budgetPlan.value = support.autoUpgradePlan
      await applyBudgetPlanControl()
      return
    }
  }
  applyRenderModeToNv()
  if (
    isCinematicRenderMode(wantedRenderMode) &&
    nvSlideLayoutActive() &&
    (activeSource || activeEmVolumeName)
  ) {
    els.layout.value = String(LAYOUT_PRESET.EQUAL_SLICES_RENDER)
    applyLayout()
    await ensureNiivueVolumesForCurrentLayout()
    applyRenderModeToNv()
  }
  if (!nvSlideLayoutActive()) nv?.drawScene()
}

function syncVolumeScaleCalibration(
  volume: NVImage | null,
  fileName = '',
): void {
  if (!nv) return
  const cal = volumeScaleCalibration(volume?.hdr, fileName)
  nv.rulerUnits = cal.rulerUnits
  nv.annotationCalibration = cal.annotationCalibration
  nv.isRulerVisible = els.showScaleBar.checked && cal.isCalibrated
}

function clearExternalSlide(): void {
  activeExternalSlideSource = null
  if (!externalSlideActive && els.externalSlideCanvas.hidden) return
  externalSlideActive = false
  externalSlideController?.clear()
  els.externalSlideCanvas.hidden = true
  els.externalSlideControl.hidden = true
  els.externalSlideSelect.replaceChildren()
  els.canvas.hidden = false
}

function syncExternalSlideSelector(
  candidates: readonly { label: string }[],
  activeIndex: number,
): void {
  els.externalSlideSelect.replaceChildren()
  for (const [index, candidate] of candidates.entries()) {
    els.externalSlideSelect.append(
      new Option(candidate.label || `Slide ${index + 1}`, String(index)),
    )
  }
  els.externalSlideSelect.value = String(activeIndex)
  els.externalSlideControl.hidden = candidates.length <= 1
}

async function performOpenExternalSlideSource(
  input: string | File[],
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return
  if (!externalSlideController) {
    externalSlideController = createExternalSlideController(
      els.externalSlideCanvas,
      {
        backend: BACKEND,
        scaleBarVisible: els.showScaleBar.checked,
      },
    )
  }
  status(`Opening ${label}…`, { progress: null })
  await disposeChunkedVolume()
  if (signal?.aborted) return
  activeSource = null
  activeEmVolumeName = null
  activeEmVolumeSource = null
  chunkPlan = null
  nvSlideView?.update({ kind: 'hidden' })
  setNvSlideLayout(false)
  els.canvas.hidden = true
  els.externalSlideCanvas.hidden = false
  externalSlideActive = true
  els.emptyState.hidden = true
  try {
    const session = await externalSlideController.open(input, {
      signal,
      onProgress(done, total) {
        status(`Indexing ${label} (${done}/${total})…`, {
          progress: total > 0 ? done / total : null,
        })
      },
    })
    if (signal?.aborted) {
      clearExternalSlide()
      return
    }
    activeExternalSlideSource = {
      input: Array.isArray(input) ? [...input] : input,
      label,
    }
    syncExternalSlideSelector(session.candidates, session.activeIndex)
    syncDownloadControl()
    status(
      `${slideKindLabel(session.kind)} loaded · ${session.activeLabel} · ${session.width} × ${session.height} · ${session.levelCount} ${session.levelCount === 1 ? 'level' : 'levels'}`,
    )
  } catch (error) {
    clearExternalSlide()
    throw error
  }
}

async function openExternalSlideSource(
  input: string | File[],
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  abortPendingNonStainLoad('New external slide superseded previous non-stain load')
  const dispatchEpoch = sceneEpoch
  const dispatchSceneSignal = sceneAbortController.signal
  const loadController = new AbortController()
  nonStainLoadController = loadController
  const signals: AbortSignal[] = [dispatchSceneSignal, loadController.signal]
  if (signal) signals.push(signal)
  const outerSignal = AbortSignal.any(signals)
  await reloadQueue.run(async (queueSignal) => {
    const taskSignal = AbortSignal.any([queueSignal, outerSignal])
    if (dispatchEpoch !== sceneEpoch || taskSignal.aborted) return
    try {
      await performOpenExternalSlideSource(input, label, taskSignal)
    } catch (error) {
      if (dispatchEpoch !== sceneEpoch || taskSignal.aborted) return
      throw error
    } finally {
      if (nonStainLoadController === loadController) {
        nonStainLoadController = null
      }
    }
  })
}

async function performOpenEmVolumeFromSource(
  input: string | File | File[],
  label: string,
  options: { preserveAnnotations?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  if (!nv || options.signal?.aborted) return
  clearExternalSlide()
  resetRenderCropForSourceChange({
    clearMeasurements: !options.preserveAnnotations,
  })
  status(`Loading EM volume ${label}…`, { progress: null })
  await disposeChunkedVolume()
  if (options.signal?.aborted) return
  activeSource = null
  activeEmVolumeName = null
  activeEmVolumeSource = null
  chunkPlan = null
  let loadTarget: string | File
  if (Array.isArray(input) && shouldStackEmFiles(input)) {
    const sorted = naturalOrder(input)
    if (els.emStackReverse.checked) sorted.reverse()
    const xNm = Number(els.emStackSpacingX.value) || 5
    const yNm = Number(els.emStackSpacingY.value) || 5
    const zNm = Number(els.emStackSpacingZ.value) || 8
    loadTarget = await stackSlices(sorted, {
      spacingUm: [xNm / 1000, yNm / 1000, zNm / 1000],
      name: `${label.replace(/\.[^.]+$/, '')}-stack.nii`,
      signal: options.signal,
      onSlice(done, total) {
        status(`Stacking EM slices (${done}/${total})…`, {
          progress: total > 0 ? done / total : null,
        })
      },
    })
    if (options.signal?.aborted) return
  } else {
    const rawTarget = Array.isArray(input) ? input[0]! : input
    if (typeof rawTarget === 'string') {
      const response = await fetch(rawTarget, { signal: options.signal })
      if (!response.ok) {
        throw new Error(`Could not fetch ${label} (HTTP ${response.status})`)
      }
      const buffer = await response.arrayBuffer()
      if (options.signal?.aborted) return
      let fileName = label
      try {
        const lastSegment = new URL(rawTarget, location.href).pathname
          .split('/')
          .filter(Boolean)
          .pop()
        if (lastSegment) fileName = decodeURIComponent(lastSegment)
      } catch {
        // Keep the display label when rawTarget is not a valid URL.
      }
      loadTarget = new File([buffer], fileName, {
        type: response.headers.get('content-type') || 'application/octet-stream',
      })
    } else {
      loadTarget = rawTarget
    }
  }
  await nv.loadVolumes([{ url: loadTarget }])
  if (options.signal?.aborted) {
    if (nv.volumes.length > 0) await nv.removeAllVolumes()
    return
  }
  const loaded = nv.volumes[0] ?? null
  if (!loaded) throw new Error(`${label} holds no readable image data`)
  activeEmVolumeName = label
  activeEmVolumeSource = {
    input: Array.isArray(input) ? [...input] : input,
    label,
  }
  syncVolumeScaleCalibration(loaded, label)
  if (nvSlideLayoutActive()) {
    els.layout.value = String(LAYOUT_PRESET.EQUAL_SLICES_RENDER)
  }
  applyLayout()
  applyRenderModeToNv()
  for (const panel of document.querySelectorAll<HTMLDetailsElement>(
    '#navigationPanel, #displayPanel',
  )) {
    panel.open = true
  }
  els.emptyState.hidden = true
  syncViewControls()
  syncDownloadControl()
  const dims = loaded.hdr?.dims
  const dimsText = dims ? `${dims[1]} × ${dims[2]} × ${dims[3]}` : ''
  status(`EM volume loaded · ${label}${dimsText ? ` · ${dimsText}` : ''}`)
}

async function openEmVolumeFromSource(
  input: string | File | File[],
  label: string,
  options: { preserveAnnotations?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  abortPendingNonStainLoad('New EM volume superseded previous non-stain load')
  const dispatchEpoch = sceneEpoch
  const dispatchSceneSignal = sceneAbortController.signal
  const loadController = new AbortController()
  nonStainLoadController = loadController
  const signals: AbortSignal[] = [dispatchSceneSignal, loadController.signal]
  if (options.signal) signals.push(options.signal)
  const outerSignal = AbortSignal.any(signals)
  await reloadQueue.run(async (queueSignal) => {
    const taskSignal = AbortSignal.any([queueSignal, outerSignal])
    if (dispatchEpoch !== sceneEpoch || taskSignal.aborted) return
    try {
      await performOpenEmVolumeFromSource(input, label, {
        ...options,
        signal: taskSignal,
      })
    } catch (error) {
      if (dispatchEpoch !== sceneEpoch || taskSignal.aborted) return
      throw error
    } finally {
      if (nonStainLoadController === loadController) {
        nonStainLoadController = null
      }
    }
  })
}

function syncCrosshairVisibility(): void {
  if (!nv) return
  // Slice crosshairs are measured in screen pixels while the 3D crosshair is
  // measured in world units. Do not draw the world-space cylinder in the
  // multiplanar preview, where a readable slice crosshair would be enormous.
  nv.is3DCrosshairVisible =
    els.showCrosshair.checked && nv.sliceType === SLICE_TYPE.RENDER
  nv.isCrossLinesVisible = false
  els.canvas.dataset.crosshairVisible = els.showCrosshair.checked ? '1' : '0'
  syncCrosshairAppearance()
  nv.drawScene()
  syncCrosshairOverlay()
  syncNvSlideView()
}

function syncInteractionTool(): void {
  if (!nv) return
  const isRender = nv.sliceType === SLICE_TYPE.RENDER
  const isNvSlide = nvSlideLayoutActive()
  const measureRequested = els.interactionTool.getAttribute('aria-pressed') === 'true'
  const isMeasuring = measureRequested && !isRender
  nv.primaryDragMode = isMeasuring && !isNvSlide
    ? DRAG_MODE.measurement
    : DRAG_MODE.crosshairPan
  els.interactionTool.disabled = isRender
  els.canvas.style.cursor = isMeasuring && !isNvSlide ? 'crosshair' : 'default'
  if (isRender) {
    els.measurementStatus.value = 'measure in a slice view'
  } else if (isMeasuring && els.clearMeasurements.disabled) {
    els.measurementStatus.value = 'drag across a structure'
  } else if (!isMeasuring) {
    els.measurementStatus.value = 'crosshair movement active'
  }
  syncNvSlideView()
}

function toggleInteractionTool(): void {
  const isMeasuring = els.interactionTool.getAttribute('aria-pressed') === 'true'
  els.interactionTool.setAttribute('aria-pressed', String(!isMeasuring))
  syncInteractionTool()
}

let nextMeasurementId = 0

function measurementAnnotations(): readonly VectorAnnotation[] {
  if (!nv) return []
  return nv.annotations.filter(
    (annotation) => annotation.shape?.type === 'measureLine',
  )
}

function annotationToMeasurement(annotation: VectorAnnotation) {
  const shape = annotation.shape
  if (!shape) return null
  const startMM = slice2DToMM(shape.start, annotation.slicePosition, annotation.sliceType)
  const endMM = slice2DToMM(shape.end, annotation.slicePosition, annotation.sliceType)
  const distance =
    annotation.stats?.length ??
    Math.hypot(endMM[0] - startMM[0], endMM[1] - startMM[1], endMM[2] - startMM[2])
  return { startMM, endMM, distance }
}

function currentMeasurements() {
  return measurementAnnotations()
    .map(annotationToMeasurement)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
}

function clearMeasurements(): void {
  const ids = measurementAnnotations().map((annotation) => annotation.id)
  if (ids.length > 0) nv?.removeAnnotations(ids)
  syncNvSlideView()
  els.clearMeasurements.disabled = true
  els.measurementStatus.value =
    els.interactionTool.getAttribute('aria-pressed') === 'true'
      ? 'drag across a structure'
      : 'crosshair movement active'
}

function sliceTypeForVolumePlane(plane: VolumePlane): number {
  switch (plane) {
    case 'axial':
      return SLICE_TYPE.AXIAL
    case 'coronal':
      return SLICE_TYPE.CORONAL
    case 'sagittal':
      return SLICE_TYPE.SAGITTAL
  }
  const exhaustive: never = plane
  return exhaustive
}

function slicePositionMMForSliceType(
  pointMM: readonly [number, number, number],
  sliceType: number,
): number {
  if (sliceType === SLICE_TYPE.CORONAL) return pointMM[1]
  if (sliceType === SLICE_TYPE.SAGITTAL) return pointMM[0]
  return pointMM[2]
}

function addNvSlideMeasurement(
  measurement: NvSlideMeasurementCreation,
): void {
  if (!nv) return
  const sliceType = sliceTypeForVolumePlane(measurement.plane)
  const annotation = nv.placeAnnotation({
    id: `zarro-measure-${++nextMeasurementId}`,
    label: nv.annotationActiveLabel,
    group: nv.annotationActiveGroup,
    sliceType,
    slicePosition: slicePositionMMForSliceType(measurement.startMM, sliceType),
    polygons: [],
    style: { ...nv.annotationStyle },
    stats: {
      area: 0,
      min: 0,
      mean: 0,
      max: 0,
      stdDev: 0,
      length: measurement.distance,
    },
    shape: {
      type: 'measureLine',
      start: mmToSlice2D([...measurement.startMM], sliceType),
      end: mmToSlice2D([...measurement.endMM], sliceType),
    },
  })
  nv.addAnnotation(annotation)
}

function removeMeasurement(index: number): void {
  if (!nv) return
  const target = measurementAnnotations()[index]
  if (!target) return
  nv.removeAnnotation(target.id)
  const remaining = measurementAnnotations().length
  els.clearMeasurements.disabled = remaining === 0
  els.measurementStatus.value =
    remaining === 0
      ? 'drag across a structure'
      : `${remaining} measurement${remaining === 1 ? '' : 's'} · right-click to remove`
  syncNvSlideView()
}

const MEASUREMENT_PICK_TOLERANCE_PX = 12

function handleMeasurementContextMenu(event: MouseEvent): void {
  if (!nv || event.shiftKey) return
  const point = nv.clientToCanvas(event.clientX, event.clientY)
  if (!point) return
  const measurements = measurementAnnotations()
  if (measurements.length === 0) return
  const picked = nv.pickAnnotation(point[0], point[1], {
    tolerancePx: MEASUREMENT_PICK_TOLERANCE_PX,
    accept: (annotation) => annotation.shape?.type === 'measureLine',
  })
  let bestIndex = picked
    ? measurements.findIndex((annotation) => annotation.id === picked.annotation.id)
    : -1
  let bestDistance = bestIndex >= 0 && picked ? picked.distance : Infinity
  // NiiVue's pickAnnotation only inspects the last rendered frame's screen
  // shapes. A measurement committed right before a right-click is already in
  // nv.annotations while its screen shape still waits for the next
  // requestAnimationFrame render (or shows the superseded drag preview ID).
  const renderedIds = new Set(nv.annotationScreenShapes.map((shape) => shape.id))
  const isHidden = nv.annotationIsHidden
  const unrendered = measurements.filter(
    (annotation) => !renderedIds.has(annotation.id) && !isHidden?.(annotation),
  )
  if (unrendered.length > 0) {
    const pixDims = nv.volumes[0]?.pixDimsRAS
    const voxelSpacingMM: readonly [number, number, number] | null =
      pixDims &&
      pixDims.length >= 4 &&
      pixDims[1] > 0 &&
      pixDims[2] > 0 &&
      pixDims[3] > 0
        ? [pixDims[1], pixDims[2], pixDims[3]]
        : (activeSource?.spacing ?? null)
    const fallback = pickMeasurementAnnotationOnTiles(
      { x: point[0], y: point[1] },
      unrendered,
      nv.getScreenTiles(),
      MEASUREMENT_PICK_TOLERANCE_PX * nv.effectiveDevicePixelRatio,
      voxelSpacingMM,
    )
    if (fallback && fallback.distance < bestDistance) {
      const target = unrendered[fallback.index]
      if (target) {
        bestIndex = measurements.findIndex((annotation) => annotation.id === target.id)
        bestDistance = fallback.distance
      }
    }
  }
  if (bestIndex < 0) return
  event.preventDefault()
  removeMeasurement(bestIndex)
}

function resetRenderCropForSourceChange(
  options: { clearMeasurements?: boolean } = {},
): void {
  if (options.clearMeasurements !== false) clearMeasurements()
  renderCropGeometry = null
  sliceViewBeforeRender = null
  if (!nv || nv.sliceType !== SLICE_TYPE.RENDER) return
  els.layout.value = String(DEFAULT_LAYOUT_ID)
  nv.renderPivotMM = null
  nv.sliceType = SLICE_TYPE.MULTIPLANAR
}

function discardUncommittedExampleLayers(): void {
  if (!activeExampleRollback) return
  const committed = activeExampleRollback
  activeExampleRollback = null
  stainLayerRuntimeLoads.clear()
  agentLayerRoots.clear()
  for (const layer of committed.snapshot.layers) {
    const root = committed.agentRoots.get(layer.id)
    if (root !== undefined) agentLayerRoots.set(layer.id, root)
  }
  stainLayers = committed.snapshot.layers.map((layer) => ({
    ...layer,
    storeUrls: [...layer.storeUrls],
  }))
  // Deselect any restored layer so a superseding custom Load does not overwrite
  // its URL with the example URL currently sitting in the form inputs.
  activeStainLayerId = null
  renderStainLayers()
  syncDandiGroupActions()
  updateUrlFromControls()
}

function cancelExampleForControlEdit(): void {
  exampleControlEditRevision += 1
  cancelActiveExample?.()
}

function abortPendingNonStainLoad(reason = 'Scene load superseded'): void {
  if (!nonStainLoadController) return
  nonStainLoadController.abort(reason)
  nonStainLoadController = null
}

function cancelExampleForSceneLoad(
  options: { replaceScene?: boolean } = {},
): void {
  const interruptingExample =
    activeExampleSwitches > 0 || activeExampleRollback !== null
  cancelActiveExample?.()
  abortPendingNonStainLoad(
    options.replaceScene
      ? 'Scene replacement superseded non-stain load'
      : 'Stain layer load superseded non-stain load',
  )
  if (!interruptingExample && !options.replaceScene) return
  if (interruptingExample) exampleSceneTakeoverRevision += 1
  sceneEpoch += 1
  sceneAbortController.abort(
    interruptingExample
      ? 'Scene load superseded example'
      : 'Scene replaced by new source',
  )
  sceneAbortController = new AbortController()
  if (interruptingExample) discardUncommittedExampleLayers()
}

function loadCustomSourceFromInput(): void {
  const rawUrls = customStoreUrls()
  if (rawUrls.length === 0) {
    cancelExampleForControlEdit()
    status('Add at least one OME-Zarr store URL before loading', { error: true })
    return
  }
  const singleUrlKind =
    rawUrls.length === 1 ? classifyRemoteUrl(rawUrls[0]!) : null
  const isFullSceneReplacement =
    singleUrlKind === 'em-file' || singleUrlKind === 'slide'
  cancelExampleForSceneLoad({ replaceScene: isFullSceneReplacement })
  resetRenderCropForSourceChange()
  shouldInitializeCustomSource = true
  els.source.value = 'custom'
  if (singleUrlKind === 'em-file') {
    openEmVolumeFromSource(rawUrls[0]!, customStoreName(rawUrls[0]!)).catch(
      reportViewerActionError,
    )
    return
  }
  if (singleUrlKind === 'slide') {
    openExternalSlideSource(rawUrls[0]!, customStoreName(rawUrls[0]!)).catch(
      reportViewerActionError,
    )
    return
  }
  clearExternalSlide()
  activeEmVolumeName = null
  activeEmVolumeSource = null
  let layer: StainLayer
  try {
    layer = commitCustomLayer()
  } catch (error) {
    status(errorText(error), { error: true })
    return
  }
  syncSourceControls()
  updateUrlFromControls()
  const loading = stainLayerRuntimes.has(layer.id)
    ? reloadVolume({ reloadSource: true })
    : loadSelectedStainLayerRuntime(layer.id)
  loading.catch(reportViewerActionError)
}

function chunkShapeFromPlan(plan: ChunkPlan): Shape3 {
  return plan.chunks.reduce<Shape3>(
    (max, chunk) => [
      Math.max(max[0], chunk.texDims[0]),
      Math.max(max[1], chunk.texDims[1]),
      Math.max(max[2], chunk.texDims[2]),
    ],
    [0, 0, 0],
  )
}

function startHudPolling(): void {
  if (pollHandle !== 0) cancelAnimationFrame(pollHandle)
  const tick = (): void => {
    const plan = chunkedVolume?.currentPlan
    if (plan && plan !== chunkPlan) {
      chunkPlan = plan
      syncActiveLodIndicator(plan)
      syncDownloadControl()
    }
    syncTileLoadingIndicator()
    syncCrosshairOverlay()
    renderHud()
    pollHandle = requestAnimationFrame(tick)
  }
  pollHandle = requestAnimationFrame(tick)
}

function selectedLayoutConfig() {
  return viewerLayoutConfig(Number(els.layout.value))
}

function selectedSliceType(): number {
  return selectedLayoutConfig().niivue.sliceType
}

function nvSlideLayoutActive(): boolean {
  return selectedLayoutConfig().kind === 'nvslide'
}

function setNvSlideLayout(active: boolean): void {
  if (active && document.activeElement === els.canvas) els.canvas.blur()
  els.viewer.classList.toggle('nvslide-layout-active', active)
  els.canvas.setAttribute('aria-hidden', String(active))
  els.canvas.tabIndex = active ? -1 : 0
  // NiiVue still redraws its geometry proxy on crosshair changes. Only the
  // hidden canvas needs a small buffer. The three visible panes use screen DPR.
  const ratio = active ? 0.25 : -1
  if (nv && nv.devicePixelRatio !== ratio) nv.devicePixelRatio = ratio
}

function applyLayout(): void {
  if (!nv) return
  const layout = selectedLayoutConfig()
  const niivue = layout.niivue
  const nvSlideActive = layout.kind === 'nvslide'
  setNvSlideLayout(nvSlideActive)
  nv.customLayout = null
  nv.showRender = niivue.showRender
  nv.multiplanarType = niivue.multiplanarType
  nv.isEqualSize = niivue.isEqualSize
  nv.sliceType = niivue.sliceType
  nv.customLayout = niivue.customLayout
  els.showScaleBar.disabled = false
  els.showScaleBar.title = ''
  syncDisplayControlsForSource(activeSource)
  if (Number(els.layout.value) === LAYOUT_PRESET.EQUAL_SLICES_VERTICAL) {
    nv.pan2Dxyzmm = crosshairCenteredPan(viewerZoom())
  }
  syncNvSlideView()
  requestAnimationFrame(() => {
    if (!nvSlideActive) {
      nv?.resize()
      nv?.drawScene()
      syncPrototypeStreamingState()
      if (stainLayerRuntimes.size > 1) {
        multiStainDetailChangeRequested = true
      }
      scheduleAdaptiveLod(true)
    } else {
      syncPrototypeStreamingState()
    }
  })
  syncCrosshairVisibility()
  syncViewControls()
  syncInteractionTool()
  renderHud()
}

async function enterOmezarrRenderCrop(source: OmezarrSource): Promise<void> {
  if (!nv) return
  const view = captureView()
  if (!view) return
  const geometry = currentFovGeometry(source)
  sliceViewBeforeRender = view
  renderCropGeometry = geometry
  stats = freshStats()
  suppressAdaptiveEvents = true
  try {
    setActiveLodLoading(geometry.level?.level)
    await disposeChunkedVolume()
    const cropReadSession = new ZarrReadSession()
    activeReadSession = cropReadSession
    setNvSlideLayout(false)
    nv.sliceType = SLICE_TYPE.RENDER
    nv.resize()
    await loadOmezarrRenderCrop(source, geometry, cropReadSession)
    const camera = nv as unknown as CameraView
    camera.crosshairPos = [0.5, 0.5, 0.5]
    nv.renderPivotMM = null
    nv.renderPan = [0, 0]
    nv.scaleMultiplier = 1
    applyRenderModeToNv()
    nv.drawScene()
    syncViewControls()
    syncInteractionTool()
    syncDownloadControl()
  } finally {
    suppressAdaptiveEvents = false
  }
}

async function leaveOmezarrRenderCrop(targetLayout: number): Promise<void> {
  if (!nv) return
  const view = sliceViewBeforeRender
  renderCropGeometry = null
  nv.renderPivotMM = null
  nv.sliceType = targetLayout
  await reloadVolume({ view })
  sliceViewBeforeRender = null
}

async function applyLayoutControl(): Promise<void> {
  if (!nv) return
  const targetLayout = selectedSliceType()
  els.layout.disabled = true
  try {
    if (
      targetLayout === SLICE_TYPE.RENDER &&
      activeSource?.kind === 'omezarr' &&
      !renderCropGeometry
    ) {
      await enterOmezarrRenderCrop(activeSource)
      return
    }
    if (renderCropGeometry && targetLayout !== SLICE_TYPE.RENDER) {
      await leaveOmezarrRenderCrop(targetLayout)
      return
    }
    if (nvSlideLayoutActive()) {
      await unmountNiivueVolumesForNvSlide()
      applyLayout()
    } else {
      applyLayout()
      await ensureNiivueVolumesForCurrentLayout()
    }
  } catch (error) {
    const view = sliceViewBeforeRender
    renderCropGeometry = null
    sliceViewBeforeRender = null
    els.layout.value = String(DEFAULT_LAYOUT_ID)
    nv.sliceType = SLICE_TYPE.MULTIPLANAR
    await reloadVolume({ view })
    status(`3D current FOV failed: ${errorText(error)}`, { error: true })
  } finally {
    els.layout.disabled = false
  }
}

function captureView(): ViewState | null {
  if (!nv) return null
  const camera = nv as unknown as CameraView
  const crosshair = camera.crosshairPos
  const pan = camera.pan2Dxyzmm
  return {
    azimuth: camera.azimuth,
    elevation: camera.elevation,
    scale: camera.scaleMultiplier,
    crosshair: [crosshair[0] ?? 0.5, crosshair[1] ?? 0.5, crosshair[2] ?? 0.5],
    pan2D: [pan?.[0] ?? 0, pan?.[1] ?? 0, pan?.[2] ?? 0, pan?.[3] ?? 1],
    renderPan: [camera.renderPan[0] ?? 0, camera.renderPan[1] ?? 0],
  }
}

function currentShareState(): ShareableViewState {
  const view = captureView()
  const defaults = defaultShareState()
  return {
    ...defaults,
    layout: Number(els.layout.value),
    azimuth: view?.azimuth ?? defaults.azimuth,
    elevation: view?.elevation ?? defaults.elevation,
    scale: view?.scale ?? defaults.scale,
    crosshair: view?.crosshair ?? defaults.crosshair,
    pan2D: view?.pan2D ?? defaults.pan2D,
    renderPan: view?.renderPan ?? defaults.renderPan,
    colormap: els.colormap.value,
    windowLevel: Number(els.windowLevel.value),
    windowWidth: Number(els.windowWidth.value),
    scrollZoomSpeed: currentScrollZoomSpeed(),
    detailBudgetGiB: currentDetailBudgetGiB(),
    showCrosshair: els.showCrosshair.checked,
    showScaleBar: els.showScaleBar.checked,
    showStats: els.showStats.checked,
    nvSlideNavigation: nvSlideView?.navigationSnapshot() ?? null,
    budgetPlan:
      wantedBudgetPlan !== DEFAULT_BUDGET_PLAN_ID ? wantedBudgetPlan : undefined,
    renderMode:
      wantedRenderMode !== DEFAULT_RENDER_MODE_ID ? wantedRenderMode : undefined,
  }
}

async function createShareLink(): Promise<void> {
  if (
    els.source.value === 'local' ||
    currentStoreUrls().some(isLocalStoreUrl) ||
    (stainLayers.length > 0 && stainLayers.every((layer) => layer.storeUrls.some(isLocalStoreUrl)))
  ) {
    status('Local OME-Zarr folders stay on your device and cannot be shared by link.', { error: true })
    return
  }
  try {
    updateUrlFromControls()
    const expandedUrl = writeShareState(
      new URL(window.location.href),
      currentShareState(),
    )
    const url = new URL(expandedUrl.origin + expandedUrl.pathname)
    url.searchParams.set(
      'state',
      await encodeCompactShareState(expandedUrl.searchParams),
    )
    const backend = expandedUrl.searchParams.get('backend')
    if (backend) url.searchParams.set('backend', backend)
    url.hash = expandedUrl.hash
    window.history.replaceState(null, '', url)
    els.shareLink.value = url.toString()
    els.shareLink.hidden = false
    els.shareLink.focus()
    els.shareLink.select()
    status('Share link ready and selected. Press Ctrl+C to copy it.')
  } catch (error) {
    if (!els.shareLink.hidden) {
      els.shareLink.focus()
      els.shareLink.select()
    }
    status(
      `Unable to create the share link: ${errorText(error)}`,
      { error: true },
    )
  }
}

function restoreView(view: ViewState | null): void {
  if (!nv || !view) return
  const camera = nv as unknown as CameraView
  camera.azimuth = view.azimuth
  camera.elevation = view.elevation
  camera.scaleMultiplier = clampViewerZoom(view.scale)
  camera.crosshairPos = view.crosshair
  focusFraction = [view.crosshair[0], view.crosshair[1], view.crosshair[2]]
  camera.pan2Dxyzmm = [
    view.pan2D[0],
    view.pan2D[1],
    view.pan2D[2],
    clampViewerZoom(view.pan2D[3]),
  ]
  camera.renderPan = view.renderPan
}

function viewerZoom(): number {
  if (!nv) return 1
  const zoom =
    nv.sliceType === SLICE_TYPE.RENDER ? nv.scaleMultiplier : nv.pan2Dxyzmm[3]
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}

function visibleSliceAxes(): number[] | null {
  const sliceType = nv?.sliceType ?? selectedSliceType()
  if (sliceType === SLICE_TYPE.MULTIPLANAR) return [0, 1, 2]
  if (sliceType === SLICE_TYPE.SAGITTAL) return [0]
  if (sliceType === SLICE_TYPE.CORONAL) return [1]
  if (sliceType === SLICE_TYPE.AXIAL) return [2]
  return null
}

function currentVisibleFovBounds(
  shape: Shape3,
  focus: Shape3 = focusFraction,
  zoom = viewerZoom(),
) {
  const sliceAxes = visibleSliceAxes()
  if ((nv?.sliceType ?? selectedSliceType()) !== SLICE_TYPE.MULTIPLANAR) {
    return visibleFovBounds(shape, focus, zoom, sliceAxes)
  }
  return screenSliceStreamingBounds(shape, focus, zoom) ??
    visibleFovBounds(shape, focus, zoom, sliceAxes)
}

function currentDetailFovBounds(
  shape: Shape3,
  focus: Shape3 = focusFraction,
  zoom = viewerZoom(),
): PrototypeFovBounds[] {
  return currentVisibleFovBounds(shape, focus, zoom)
}

function screenSliceStreamingBounds(
  shape: Shape3,
  focus: Shape3 = focusFraction,
  zoom = viewerZoom(),
): PrototypeFovBounds[] | null {
  if (!nv || nv.sliceType !== SLICE_TYPE.MULTIPLANAR) return null
  const screenSlices = nv.view?.screenSlices ?? []
  const pan = nv.pan2Dxyzmm
  const volume = activeVolume()
  const volumeMin = volume?.extentsMin
  const volumeMax = volume?.extentsMax
  if (!volumeMin || !volumeMax) return null
  const crosshair = nv.crosshairPos
  const sliceFractions = [0, 1, 2].map((axis) => {
    const fraction = crosshair[axis]
    return Number.isFinite(fraction) ? fraction : focus[axis]
  }) as Shape3
  const bounds = prototypeStreamingFovBoundsFromScreenSlices(
    shape,
    [volumeMin[0], volumeMin[1], volumeMin[2]],
    [volumeMax[0], volumeMax[1], volumeMax[2]],
    sliceFractions,
    [pan[0] ?? 0, pan[1] ?? 0, pan[2] ?? 0, zoom],
    screenSlices,
  )
  return bounds.length === 3 ? bounds : null
}

function syncPrototypeStreamingState(): void {
  if (!activeSource) return
  const bounds = screenSliceStreamingBounds(activeSource.shape)
  els.canvas.dataset.streamingFovMode = bounds ? 'screen-slices' : 'fallback'
  els.canvas.dataset.streamingSlabSpans = (bounds ?? [])
    .map((slab) =>
      slab.max
        .map((maximum, axis) =>
          Number((maximum - slab.min[axis]).toFixed(3)),
        )
        .join('x'),
    )
    .join(';')
  els.canvas.dataset.streamingSlabBounds = (bounds ?? [])
    .map(
      (slab) =>
        `${slab.min.map((value) => Number(value.toFixed(3))).join(',')}:` +
        slab.max.map((value) => Number(value.toFixed(3))).join(','),
    )
    .join(';')
  els.canvas.dataset.streamingScreenRects = (nv?.view?.screenSlices ?? [])
    .filter((tile) => tile.axCorSag !== SLICE_TYPE.RENDER)
    .map((tile) =>
      (tile.leftTopWidthHeight ?? [])
        .map((value) => Number(value.toFixed(1)))
        .join(','),
    )
    .join(';')
  els.canvas.dataset.streamingScreenLayout = (nv?.view?.screenSlices ?? [])
    .map(
      (tile) =>
        `${tile.axCorSag}:` +
        (tile.leftTopWidthHeight ?? [])
          .map((value) => Number(value.toFixed(1)))
          .join(','),
    )
    .join(';')
  delete els.canvas.dataset.streamingPrimaryPlane
  delete els.canvas.dataset.streamingAxisZooms
}

function syncNvSlideView(): void {
  if (!nvSlideView) return
  if (!nvSlideLayoutActive()) {
    nvSlideView.update({ kind: 'hidden' })
    return
  }
  const source = activeSource
  if (
    !source ||
    !activeChunkSource ||
    !activeReadSession ||
    source.kind === 'synthetic' ||
    renderCropGeometry
  ) {
    const state: NvSlideViewState = {
      kind: 'unavailable',
      reason: renderCropGeometry
        ? 'NVSlide is available in 2D layouts.'
        : 'Load an OME-Zarr source to use NVSlide.',
    }
    nvSlideView.update(state)
    return
  }
  const win = source.defaultWindow
  const crosshair =
    nv && nv.volumes.length > 0 ? nv.crosshairPos : focusFraction
  const state: NvSlideViewState = {
    kind: 'ready',
    source: activeChunkSource,
    tileReads: activeReadSession.tileReads,
    sourceId: source.id,
    sourceName: source.name,
    colorModel: source.colorModel,
    window: [win.min, win.max],
    crosshair: [
      crosshair[0] ?? 0.5,
      crosshair[1] ?? 0.5,
      crosshair[2] ?? 0.5,
    ],
    zoom: Math.max(0.01, viewerZoom()),
    showCrosshair: els.showCrosshair.checked,
    showScaleBar: els.showScaleBar.checked,
    interactionMode:
      els.interactionTool.getAttribute('aria-pressed') === 'true'
        ? 'measurement'
        : 'navigation',
    measurements: currentMeasurements(),
  }
  nvSlideView.update(state)
}

function applyNvSlideCrosshair(
  crosshair: Fraction3,
): void {
  if (!nv) return
  const next: Shape3 = [crosshair[0], crosshair[1], crosshair[2]]
  focusFraction = next
  nv.crosshairPos = next
  if (!nvSlideLayoutActive()) {
    nv.drawScene()
    scheduleAdaptiveLod(true)
  }
  syncAxialSliceControl()
  syncPrototypeStreamingState()
  syncViewControls()
  syncDownloadControl()
  syncNvSlideView()
}

function syncCrosshairAppearance(): void {
  if (!nv || !activeSource) return
  const isRender = nv.sliceType === SLICE_TYPE.RENDER
  const cameraZoom = Number.isFinite(nv.scaleMultiplier) && nv.scaleMultiplier > 0
    ? nv.scaleMultiplier
    : 1
  const crosshair = !els.showCrosshair.checked
    ? { width: 0, gap: 0 }
    : isRender
      ? crosshairAppearanceForSpacing(activeSource.crosshairSpacing, cameraZoom)
      : { width: 2, gap: 8 }
  // Update both related values before the next frame. The individual NiiVue
  // setters each redraw, which would add two redundant renders per wheel event.
  nv.model.ui.crosshairWidth = crosshair.width
  nv.model.ui.crosshairGap = crosshair.gap
  els.canvas.dataset.crosshairWidth = String(crosshair.width)
  els.canvas.dataset.crosshairGap = String(crosshair.gap)
}

function syncCrosshairOverlay(): void {
  if (!nv || nvSlideLayoutActive() || !els.showCrosshair.checked || nv.volumes.length === 0) {
    els.crosshairOverlay.setAttribute('hidden', '')
    return
  }
  const point = nv.getCrosshairPos()
  const paths: string[] = []
  const deviceScale = els.canvas.width / Math.max(1, els.canvas.clientWidth)
  const gap = 8 * deviceScale
  for (const tile of nv.view?.screenSlices ?? []) {
    const rect = tile.leftTopWidthHeight
    const matrix = tile.mvpMatrix
    if (!rect || !matrix || tile.axCorSag === SLICE_TYPE.RENDER) continue
    const [worldX, worldY, worldZ] = point
    const clipX =
      matrix[0] * worldX +
      matrix[4] * worldY +
      matrix[8] * worldZ +
      matrix[12]
    const clipY =
      matrix[1] * worldX +
      matrix[5] * worldY +
      matrix[9] * worldZ +
      matrix[13]
    const clipW =
      matrix[3] * worldX +
      matrix[7] * worldY +
      matrix[11] * worldZ +
      matrix[15]
    if (!Number.isFinite(clipW) || Math.abs(clipW) < 1e-8) continue
    const x = rect[0] + ((clipX / clipW + 1) * rect[2]) / 2
    const y = rect[1] + ((1 - clipY / clipW) * rect[3]) / 2
    const left = rect[0]
    const top = rect[1]
    const right = left + rect[2]
    const bottom = top + rect[3]
    if (x < left || x > right || y < top || y > bottom) continue
    paths.push(
      `M${left},${y}L${Math.max(left, x - gap)},${y}`,
      `M${Math.min(right, x + gap)},${y}L${right},${y}`,
      `M${x},${top}L${x},${Math.max(top, y - gap)}`,
      `M${x},${Math.min(bottom, y + gap)}L${x},${bottom}`,
    )
  }
  const path = paths.join('')
  els.crosshairOverlay.setAttribute(
    'viewBox',
    `0 0 ${els.canvas.width} ${els.canvas.height}`,
  )
  els.crosshairOverlay.toggleAttribute('hidden', path.length === 0)
  if (path === displayedCrosshairPath) return
  displayedCrosshairPath = path
  els.crosshairOutline.setAttribute('d', path)
  els.crosshairLines.setAttribute('d', path)
}

function panExtent(axis: number): number {
  const volume = activeVolume()
  const min = volume?.extentsMin
  const max = volume?.extentsMax
  if (!min || !max) return 1
  const extent = Math.abs((max[axis] ?? 0) - (min[axis] ?? 0))
  return Number.isFinite(extent) && extent > 0 ? extent : 1
}

function syncFocusFromPan(): boolean {
  if (!nv) return false
  const pan = nv.pan2Dxyzmm
  const nextPan: Shape3 = [pan[0] ?? 0, pan[1] ?? 0, pan[2] ?? 0]
  const changed = nextPan.some(
    (value, axis) => Math.abs(value - lastPanForFocus[axis]) > 0.0001,
  )
  if (!changed) return false
  lastPanForFocus = nextPan
  focusFraction = [0, 1, 2].map((axis) =>
    Math.min(1, Math.max(0, 0.5 - (pan[axis] ?? 0) / panExtent(axis))),
  ) as Shape3
  return true
}

function axialSliceCount(): number {
  let count = activeSource?.shape[2] ?? 0
  if (
    activeSource?.kind === 'omezarr' ||
    activeSource?.kind === 'omezarr-mosaic'
  ) {
    const level = detailLevelForView(activeSource, viewerZoom())
    count = activeSource.levels[level]?.shape[2] ?? count
  }
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
}

function axialSliceNavigationEnabled(): boolean {
  if (!nv || !hasActiveViewerVolume() || axialSliceCount() <= 1) return false
  return nvSlideLayoutActive() || nv.sliceType !== SLICE_TYPE.RENDER
}

function syncAxialSliceControl(): void {
  const count = axialSliceCount()
  const fraction =
    nv && nv.volumes.length > 0 ? (nv.crosshairPos[2] ?? 0.5) : focusFraction[2]
  const index = axialSliceIndex(fraction, count)
  els.axialSlice.min = '0'
  els.axialSlice.max = String(Math.max(0, count - 1))
  els.axialSlice.value = String(index)
  els.axialSlice.disabled = !axialSliceNavigationEnabled()
  els.axialSliceValue.value = count > 0 ? `${index + 1} / ${count}` : '—'
}

function setAxialSlice(index: number): void {
  if (!nv || !axialSliceNavigationEnabled()) return
  const count = axialSliceCount()
  const boundedIndex = Math.min(count - 1, Math.max(0, index))
  const fraction = axialSliceFraction(boundedIndex, count)
  const current = nv.volumes.length > 0 ? nv.crosshairPos : focusFraction
  nv.crosshairPos = [current[0] ?? 0.5, current[1] ?? 0.5, fraction]
  focusFraction = [focusFraction[0], focusFraction[1], fraction]
  // At detail zooms, sagittal and coronal panels show only a narrow Z span.
  // Follow the selected axial slice on that shared axis while preserving the
  // user's X/Y framing. At overview zoom, zero pan keeps the full range visible.
  const pan = nv.pan2Dxyzmm
  const centeredZ = pan[3] > 1 ? panForCrosshair()[2] : 0
  if (pan[2] !== centeredZ) nv.pan2Dxyzmm = [pan[0], pan[1], centeredZ, pan[3]]
  syncPrototypeStreamingState()
  syncViewControls()
  syncDownloadControl()
  if (nvSlideLayoutActive()) {
    syncNvSlideView()
  } else {
    scheduleAdaptiveLod(true)
  }
}

function applyAxialSliceControl(): void {
  setAxialSlice(Number(els.axialSlice.value))
}

function handleAxialSliceKeys(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target
  if (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches('input, select, textarea, button'))
  ) {
    return
  }
  const direction =
    event.key === 'ArrowRight' || event.key === 'ArrowUp'
      ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
        ? -1
        : 0
  if (direction === 0 || !axialSliceNavigationEnabled()) return
  event.preventDefault()
  event.stopPropagation()
  const next = Math.min(
    Number(els.axialSlice.max),
    Math.max(0, Number(els.axialSlice.value) + direction),
  )
  setAxialSlice(next)
}

function syncViewControls(): void {
  const levels = pyramidLevels(activeSource)
  const levelCount = levels.length
  const adaptiveLevel =
    activeSource?.kind === 'omezarr' || activeSource?.kind === 'omezarr-mosaic'
      ? detailLevelForView(activeSource, viewerZoom())
      : detailLevelForZoom(levelCount - 1, viewerZoom(), levelCount)
  const appliedLevel =
    levelCount === 0
      ? 0
      : fixedZarrLevel ?? adaptiveLevel
  const zoomDisplay = zoomLevelControlDisplay(
    appliedLevel,
    pendingZoomLevel,
    levelCount,
  )
  els.zoom.value = String(zoomDisplay.value)
  els.zoomValue.value = zoomDisplay.label
  const isRender = nv?.sliceType === SLICE_TYPE.RENDER
  const pan = isRender ? nv?.renderPan : nv?.pan2Dxyzmm
  for (let axis = 0; axis < 3; axis++) {
    const percent = pan
      ? Math.min(
          100,
          Math.max(
            -100,
            isRender
              ? (pan[axis] ?? 0) * 100
              : ((pan[axis] ?? 0) / panExtent(axis)) * 100,
          ),
        )
      : 0
    els.pan[axis].value = String(Math.round(percent))
    els.panValue[axis].value = `${Math.round(percent)}%`
    els.pan[axis].disabled =
      !hasActiveViewerVolume() || (isRender && axis === 2)
  }
  const zoomDisabled = !hasActiveViewerVolume() || levelCount === 0
  els.zoom.disabled = zoomDisabled
  els.applyZoom.disabled = zoomDisabled || !zoomDisplay.canApply
  syncAxialSliceControl()
}

function currentScrollZoomSpeed(): number {
  const speed = Number(els.scrollZoomSpeed.value)
  return Number.isFinite(speed) ? Math.min(10, Math.max(0.25, speed)) : 5
}

function syncScrollZoomSpeed(): void {
  const speed = currentScrollZoomSpeed()
  els.scrollZoomSpeed.value = String(speed)
  els.scrollZoomSpeedValue.value = `${Number(speed.toFixed(2))}×`
}

function currentDetailBudgetGiB(): number {
  const budget = Number(els.detailBudget.value)
  return Number.isFinite(budget)
    ? Math.min(8, Math.max(0.5, budget))
    : DEFAULT_DETAIL_BUDGET_GIB
}

function currentDetailBudgetBytes(): number {
  return currentDetailBudgetGiB() * 1024 * 1024 * 1024
}

function syncDetailBudget(): void {
  const budget = currentDetailBudgetGiB()
  els.detailBudget.value = String(budget)
  els.detailBudgetValue.value = `${Number(budget.toFixed(1))} GiB`
}

async function applyDetailBudget(): Promise<void> {
  syncDetailBudget()
  updateUrlFromControls()
  if (stainLayerRuntimes.size === 0) return
  const mounted = [...stainLayerRuntimes.values()].filter(
    (runtime): runtime is StainLayerRuntime & { chunkedVolume: NVChunkedVolume } =>
      runtime.chunkedVolume !== null,
  )
  if (mounted.length === 0) {
    syncDownloadControl()
    return
  }
  const updates = mounted.map((runtime) => {
    runtime.readSession.renew()
    return runtime.chunkedVolume.setBudget(currentDetailBudgetBytes())
  })
  setActiveLodLoading(currentDetailLevel ?? undefined)
  syncDownloadControl()
  await Promise.all(updates)
}

function updateZoomSelection(): void {
  const level = Number(els.zoom.value)
  pendingZoomLevel = Number.isInteger(level) && level >= 0 ? level : null
  syncViewControls()
}

function applyZoomControl(): void {
  if (!nv) return
  const level = pendingZoomLevel
  const levelCount = pyramidLevels(activeSource).length
  if (level === null || levelCount === 0) return
  pendingZoomLevel = null
  fixedZarrLevel = null
  const zoom = zoomForDetailLevel(level, levelCount)
  if (nv.sliceType === SLICE_TYPE.RENDER) {
    nv.scaleMultiplier = zoom
  } else {
    const pan = nv.pan2Dxyzmm
    nv.pan2Dxyzmm =
      Number(els.layout.value) === LAYOUT_PRESET.EQUAL_SLICES_VERTICAL
        ? crosshairCenteredPan(zoom)
        : [pan[0], pan[1], pan[2], zoom]
    nv.scaleMultiplier = zoom
  }
  syncCrosshairAppearance()
  syncPrototypeStreamingState()
  if (nvSlideLayoutActive()) {
    currentDetailLevel = level
    const activeRuntime = activeStainRuntime()
    if (activeRuntime) activeRuntime.detailLevel = level
    syncActiveLodIndicator(null)
    syncNvSlideView()
  } else {
    nv.drawScene()
  }
  updateUrlFromControls()
  syncViewControls()
  syncDownloadControl()
  if (!nvSlideLayoutActive()) {
    if (stainLayerRuntimes.size > 1) multiStainDetailChangeRequested = true
    scheduleAdaptiveLod()
  }
}

async function applyZarrLevelControl(): Promise<void> {
  const selected = els.zarrLevel.value
  fixedZarrLevel = /^\d+$/.test(selected) ? Number(selected) : null
  requestedBaseLevel = fixedZarrLevel
  updateUrlFromControls()
  els.zarrLevel.disabled = true
  if (stainLayerRuntimes.size > 1) {
    multiStainDetailChangeRequested = true
    scheduleAdaptiveLod()
    await waitForAdaptiveLodIdle()
    return
  }
  await reloadVolume({ reloadSource: true, preserveView: true })
}

function applyPanControls(): void {
  if (!nv) return
  if (nv.sliceType === SLICE_TYPE.RENDER) {
    nv.renderPan = [
      Number(els.pan[0].value) * 0.01,
      Number(els.pan[1].value) * 0.01,
    ]
    syncViewControls()
    return
  }
  const pan = els.pan.map((control, axis) => {
    const percent = Number(control.value)
    return (Number.isFinite(percent) ? percent : 0) * panExtent(axis) * 0.01
  }) as Shape3
  nv.pan2Dxyzmm = [pan[0], pan[1], pan[2], viewerZoom()]
  syncFocusFromPan()
  nv.drawScene()
  syncViewControls()
  syncDownloadControl()
  scheduleAdaptiveLod(true)
}

function panForCrosshair(): Shape3 {
  if (!nv) return [0, 0, 0]
  const volume = activeVolume()
  const crosshair = nv.crosshairPos
  const min = volume?.extentsMin
  const max = volume?.extentsMax
  if (!min || !max) return [0, 0, 0]
  return [
    (max[0] - min[0]) * (0.5 - (crosshair[0] ?? 0.5)),
    (max[1] - min[1]) * (0.5 - (crosshair[1] ?? 0.5)),
    (max[2] - min[2]) * (0.5 - (crosshair[2] ?? 0.5)),
  ]
}

function crosshairCenteredPan(
  zoom: number,
): [number, number, number, number] {
  const centered = panForCrosshair()
  return [centered[0], centered[1], centered[2], zoom]
}

function cursorAnchoredPan(
  event: WheelEvent,
  zoom: number,
): [number, number, number, number] | null {
  if (!nv || !nv.view) return null
  const rect = els.canvas.getBoundingClientRect()
  if (!(rect.width > 0) || !(rect.height > 0)) return null
  const canvasX =
    (event.clientX - rect.left) * (els.canvas.width / rect.width)
  const canvasY =
    (event.clientY - rect.top) * (els.canvas.height / rect.height)
  const hit = nv.view.hitTest(canvasX, canvasY)
  if (!hit || hit.isRender) return null
  const slice = nv.view.screenSlices[hit.tileIndex]
  if (
    !slice?.mvpMatrix ||
    !slice.planeNormal ||
    !slice.planePoint
  ) {
    return null
  }
  const anchorMM = pointOnSlicePlane(
    hit.normalizedX,
    hit.normalizedY,
    slice.mvpMatrix,
    slice.planeNormal,
    slice.planePoint,
  )
  if (!anchorMM) return null
  return anchoredSlicePan(nv.pan2Dxyzmm, slice, anchorMM, zoom)
}

function handleWheelZoom(event: WheelEvent): void {
  if (!nv) return
  event.preventDefault()
  event.stopImmediatePropagation()
  pendingZoomLevel = null
  if (fixedZarrLevel !== null) {
    fixedZarrLevel = null
    updateUrlFromControls()
  }
  if (nv.sliceType === SLICE_TYPE.RENDER) {
    nv.scaleMultiplier = wheelZoomValue(
      nv.scaleMultiplier,
      event.deltaY,
      event.deltaMode,
      els.canvas.clientHeight,
      currentScrollZoomSpeed(),
    )
  } else {
    const current = nv.pan2Dxyzmm[3] || 1
    const zoom = wheelZoomValue(
      current,
      event.deltaY,
      event.deltaMode,
      els.canvas.clientHeight,
      currentScrollZoomSpeed(),
    )
    const currentPan = nv.pan2Dxyzmm
    if (Number(els.layout.value) === LAYOUT_PRESET.EQUAL_SLICES_VERTICAL) {
      nv.pan2Dxyzmm = crosshairCenteredPan(zoom)
    } else {
      const anchoredPan = cursorAnchoredPan(event, zoom)
      nv.pan2Dxyzmm = anchoredPan ?? (
        zoom > 1
          ? [currentPan[0], currentPan[1], currentPan[2], zoom]
          : [0, 0, 0, zoom]
      )
    }
    nv.scaleMultiplier = zoom
  }
  syncCrosshairAppearance()
  syncPrototypeStreamingState()
  nv.drawScene()
  syncViewControls()
  syncDownloadControl()
  const runtime = activeStainRuntime()
  if (
    stainLayerRuntimes.size > 1 &&
    runtime &&
    detailLevelForView(runtime.source, viewerZoom()) !== runtime.detailLevel
  ) {
    multiStainDetailChangeRequested = true
  }
  scheduleAdaptiveLod()
}

function detailLevelForView(
  source: OmezarrSource | OmezarrMosaicSource,
  zoom: number,
): number {
  if (fixedZarrLevel !== null) {
    return Math.min(
      source.levels.length - 1,
      Math.max(0, fixedZarrLevel),
    )
  }
  return detailLevelForZoom(
    source.levels.length - 1,
    zoom,
    source.levels.length,
  )
}

let currentDetailLevel: number | null = null

function adaptiveRequestKey(
  targetLevel: number,
  focus: Shape3,
  bounds: PrototypeFovBounds[],
): string {
  const roundedFocus = focus.map((value) => value.toFixed(6)).join(',')
  const roundedBounds = bounds
    .map((slab) =>
      [...slab.min, ...slab.max]
        .map((value) => value.toFixed(3))
        .join(','),
    )
    .join(';')
  return `${targetLevel}|${roundedFocus}|${roundedBounds}`
}

function scheduleAdaptiveLod(focusMoved = false): void {
  if (suppressAdaptiveEvents || stainLayerSceneMutationDepth > 0) {
    deferredAdaptiveLod = true
    deferredAdaptiveFocusMoved ||= focusMoved
    return
  }
  adaptiveLodRequested = true
  if (!adaptiveLodRunning) drainAdaptiveLodRequests().catch(reportViewerActionError)
}

async function waitForAdaptiveLodIdle(): Promise<void> {
  const startedAt = performance.now()
  while (adaptiveLodRunning) {
    if (performance.now() - startedAt > 120_000) {
      throw new Error('Timed out waiting for stain detail rendering')
    }
    await new Promise((resolve) => window.setTimeout(resolve, 50))
  }
}

function flushDeferredAdaptiveLod(): void {
  if (
    suppressAdaptiveEvents ||
    stainLayerSceneMutationDepth > 0 ||
    !deferredAdaptiveLod
  ) {
    return
  }
  const focusMoved = deferredAdaptiveFocusMoved
  deferredAdaptiveLod = false
  deferredAdaptiveFocusMoved = false
  scheduleAdaptiveLod(focusMoved)
}

async function drainAdaptiveLodRequests(): Promise<void> {
  adaptiveLodRunning = true
  try {
    while (adaptiveLodRequested) {
      adaptiveLodRequested = false
      await applyAdaptiveLodRequest()
    }
  } catch (error) {
    status(`Adaptive stain detail failed: ${errorText(error)}`, { error: true })
  } finally {
    adaptiveLodRunning = false
    syncViewControls()
    if (adaptiveLodRequested) drainAdaptiveLodRequests().catch(reportViewerActionError)
  }
}

async function applyAdaptiveLodRequest(): Promise<void> {
  if (!nv || nvSlideLayoutActive()) return
  if (isSlicesBudgetPlan(effectiveBudgetPlan)) return
  const runtimes = [...stainLayerRuntimes.values()].filter(
    (runtime): runtime is StainLayerRuntime & { chunkedVolume: NVChunkedVolume } =>
      runtime.chunkedVolume !== null,
  )
  const primary = runtimes.find((runtime) => volumeIndexForRuntime(runtime) === 0)
  if (!primary) return

  const target = detailLevelForView(primary.source, viewerZoom())
  if (runtimes.length > 1) {
    if (multiStainDetailChangeRequested) {
      multiStainDetailChangeRequested = false
      await refocusMultiStainVolumes(runtimes)
    } else {
      // Hot-swapping any chunk plan while a streamed overlay is registered can
      // detach pending bricks from NiiVue's shared pump. At a stable detail
      // level keep the resident multi-stain plans rather than refocusing them.
      for (const runtime of runtimes) {
        const runtimeBounds = currentDetailFovBounds(runtime.source.shape)
        runtime.lastAdaptiveRequestKey = adaptiveRequestKey(
          target,
          focusFraction,
          runtimeBounds,
        )
      }
    }
    return
  }

  const bounds = currentDetailFovBounds(primary.source.shape)
  const requestKey = adaptiveRequestKey(target, focusFraction, bounds)
  if (requestKey !== primary.lastAdaptiveRequestKey) {
    primary.lastAdaptiveRequestKey = requestKey
    primary.readSession.renew()
    const targetChanged = updateAdaptiveLodDetail(
      primary.chunkedVolume,
      primary.detailLevel,
      target,
    )
    primary.detailLevel = target
    const focusing = primary.chunkedVolume.setFocus(focusFraction, bounds)
    if (primary.layerId === activeStainLayerId) {
      currentDetailLevel = target
      lastAdaptiveRequestKey = requestKey
      if (targetChanged) setActiveLodLoading(target)
    }
    await focusing
    await waitForStainLayerRefocus(primary.chunkedVolume)
  }

  const active = activeStainRuntime()
  if (active) {
    currentDetailLevel = active.detailLevel
    lastAdaptiveRequestKey = active.lastAdaptiveRequestKey
  }
}

async function refocusMultiStainVolumes(
  runtimes: Array<StainLayerRuntime & { chunkedVolume: NVChunkedVolume }>,
): Promise<void> {
  const requests = runtimes.map((runtime) => {
    const targetLevel = detailLevelForView(runtime.source, viewerZoom())
    const bounds = currentDetailFovBounds(runtime.source.shape)
    return {
      runtime,
      targetLevel,
      bounds,
      requestKey: adaptiveRequestKey(targetLevel, focusFraction, bounds),
    }
  })

  const activeRequest = requests.find(
    ({ runtime }) => runtime.layerId === activeStainLayerId,
  )
  if (activeRequest) {
    currentDetailLevel = activeRequest.targetLevel
    lastAdaptiveRequestKey = activeRequest.requestKey
    setActiveLodLoading(activeRequest.targetLevel)
  }

  await refocusLoadedStainVolumes(
    requests.map(({ runtime, targetLevel, bounds }) => ({
      readSession: runtime.readSession,
      controller: runtime.chunkedVolume,
      targetLevel,
      focus: focusFraction,
      bounds,
    })),
    waitForStainLayerRefocus,
  )

  for (const { runtime, targetLevel, requestKey } of requests) {
    runtime.detailLevel = targetLevel
    runtime.lastAdaptiveRequestKey = requestKey
  }
  const active = activeStainRuntime()
  if (active?.chunkedVolume) {
    currentDetailLevel = active.detailLevel
    lastAdaptiveRequestKey = active.lastAdaptiveRequestKey
    chunkPlan = active.chunkedVolume.currentPlan
    syncActiveLodIndicator(chunkPlan)
  }
}

async function disposeChunkedVolume(): Promise<void> {
  nvSlideView?.update(
    nvSlideLayoutActive()
      ? { kind: 'unavailable', reason: 'The volume is being replaced.' }
      : { kind: 'hidden' },
  )
  for (const runtime of stainLayerRuntimes.values()) {
    runtime.readSession.abort('All stain layers disposed')
    runtime.chunkedVolume?.dispose()
  }
  stainLayerRuntimes.clear()
  chunkedVolume = null
  nvSlideProxyVolume = null
  activeChunkSource = null
  activeReadSession = null
  currentDetailLevel = null
  lastAdaptiveRequestKey = null
  if (nv && nv.volumes.length > 0) await nv.removeAllVolumes()
  syncStainLayerTelemetry()
  syncNvSlideView()
}

function createNvSlideProxyVolume(options: {
  source: OmezarrSource | OmezarrMosaicSource
  chunkSource: RgbaPlaneChunkSource
  layerId: string | null
  layerName: string | null
  window: { min: number; max: number }
  colormap: string
  opacity: number
}): NVImage {
  const { source, chunkSource, layerId, layerName, window: win, colormap, opacity } = options
  const base = chunkSource.levels[0]
  const [nx, ny, nz] = base?.shape ?? source.shape
  const [sx, sy, sz] = base?.spacing ?? [1, 1, 1]
  const srcAffine = chunkSource.affine
  let proxyAffine: number[]
  if (srcAffine && srcAffine.length === 16) {
    proxyAffine = [...srcAffine]
    for (let row = 0; row < 3; row++) {
      const a0 = srcAffine[row * 4 + 0]!
      const a1 = srcAffine[row * 4 + 1]!
      const a2 = srcAffine[row * 4 + 2]!
      proxyAffine[row * 4 + 0] = a0 * nx
      proxyAffine[row * 4 + 1] = a1 * ny
      proxyAffine[row * 4 + 2] = a2 * nz
      proxyAffine[row * 4 + 3] =
        srcAffine[row * 4 + 3]! +
        0.5 * (a0 * (nx - 1) + a1 * (ny - 1) + a2 * (nz - 1))
    }
  } else {
    proxyAffine = [
      nx * sx, 0, 0, 0.5 * (nx - 1) * sx,
      0, ny * sy, 0, 0.5 * (ny - 1) * sy,
      0, 0, nz * sz, 0.5 * (nz - 1) * sz,
      0, 0, 0, 1,
    ]
  }
  // 1-voxel in-memory geometry skeleton: preserves exact mm/frac transforms,
  // volume opacities, and WebMCP metadata while NVSlide renders 2D tiles
  // directly — zero 3D octree bricks are ever planned or fetched.
  const proxy = createStreamingNVImage({
    id: `${layerId ?? source.id}-nvslide-proxy-${++streamedVolumeRevision}`,
    name: layerName ?? source.name,
    shape: [1, 1, 1],
    spacing: [nx * sx, ny * sy, nz * sz],
    affine: proxyAffine,
    datatypeCode: 2,
    xyztUnits: chunkSource.xyztUnits,
    calMin: win.min,
    calMax: win.max,
    colormap,
    opacity,
  })
  proxy.img = new Uint8Array(1)
  return proxy
}

async function mountChunkedVolumeOnNiivue(options: {
  source: OmezarrSource | OmezarrMosaicSource
  chunkSource: RgbaPlaneChunkSource
  readSession: ZarrReadSession
  layerId: string | null
  layerName: string | null
  window: { min: number; max: number }
  colormap: string
  opacity: number
  minLevel: number
  focusBounds: PrototypeFovBounds[]
}): Promise<NVChunkedVolume | null> {
  if (!nv) return null
  const {
    source,
    chunkSource,
    readSession,
    layerId,
    layerName,
    window: win,
    colormap,
    opacity,
    minLevel,
    focusBounds,
  } = options
  syncBudgetPlanOptions(source)
  const useSlicesPlan = isSlicesBudgetPlan(effectiveBudgetPlan)
  const customPlan =
    effectiveBudgetPlan !== DEFAULT_BUDGET_PLAN_ID
      ? budgetPlanSpec(effectiveBudgetPlan, currentDetailBudgetBytes())
      : null
  const volumeId = `${layerId ?? source.id}-render-${++streamedVolumeRevision}`
  const created = await nv.loadChunkedVolume(
    chunkSource,
    useSlicesPlan && customPlan
      ? {
          id: volumeId,
          name: layerName ?? source.name,
          calMin: win.min,
          calMax: win.max,
          colormap,
          opacity,
          budgetPlan: customPlan,
          minLevel,
          cellEdge: ADAPTIVE_CELL_EDGE,
          halo: STREAMING_CHUNK_HALO,
          maxConcurrentLoads: ADAPTIVE_MAX_BRICKS,
        }
      : {
          // NiiVue keys its streamed texture cache by volume URL, which defaults
          // to the id. A controller rebuilt with a disposed id can otherwise reuse
          // an empty manager and report zero pending work with nothing resident.
          id: volumeId,
          name: layerName ?? source.name,
          calMin: win.min,
          calMax: win.max,
          colormap,
          opacity,
          ...(customPlan ? { budgetPlan: customPlan } : {}),
          focus: focusFraction,
          radius: fineLodRadiusForShape(source.shape, ADAPTIVE_FINE_RADIUS),
          minLevel,
          budgetBytes: currentDetailBudgetBytes(),
          maxBricks: ADAPTIVE_MAX_BRICKS,
          cellEdge: ADAPTIVE_CELL_EDGE,
          halo: STREAMING_CHUNK_HALO,
          detail: 0.1,
          debounceMs: LOD_DEBOUNCE_MS,
          // Let requests reach the abort-aware pool immediately. The pool preserves
          // the measured-optimal six-wide network/decode concurrency.
          maxConcurrentLoads: ADAPTIVE_MAX_BRICKS,
        },
  )
  if (!useSlicesPlan && focusBounds.length > 0) {
    await created.setFocus(focusFraction, focusBounds)
    if (readSession.lifetimeSignal.aborted) {
      created.dispose()
      const idx = nv.volumes.indexOf(created.volume)
      if (idx >= 0) await nv.removeVolume(idx)
      return null
    }
  }
  created.volume.chunkExplode = { enabled: false }
  return created
}

async function unmountNiivueVolumesForNvSlide(): Promise<void> {
  if (!nv) return
  let changed = false
  for (const runtime of stainLayerRuntimes.values()) {
    if (!runtime.chunkedVolume) continue
    runtime.colormap = runtime.chunkedVolume.volume.colormap ?? runtime.colormap
    const opacity = runtime.chunkedVolume.volume.opacity ?? (runtime.layerId === activeStainLayerId ? 1 : 0)
    const index = volumeIndexForRuntime(runtime)
    runtime.chunkedVolume.dispose()
    runtime.chunkedVolume = null
    runtime.lastAdaptiveRequestKey = null
    if (index >= 0) await nv.removeVolume(index)
    const layer = stainLayers.find((entry) => entry.id === runtime.layerId)
    const proxy = createNvSlideProxyVolume({
      source: runtime.source,
      chunkSource: runtime.chunkSource,
      layerId: runtime.layerId,
      layerName: layer?.name ?? null,
      window: windowForStainRuntime(runtime),
      colormap: runtime.colormap,
      opacity,
    })
    await nv.addVolume(proxy)
    runtime.proxyVolume = proxy
    changed = true
  }
  if (chunkedVolume) {
    const vol = chunkedVolume.volume
    const index = nv.volumes.indexOf(vol)
    chunkedVolume.dispose()
    chunkedVolume = null
    if (index >= 0) await nv.removeVolume(index)
    if (
      stainLayerRuntimes.size === 0 &&
      activeChunkSource &&
      activeSource &&
      (activeSource.kind === 'omezarr' || activeSource.kind === 'omezarr-mosaic')
    ) {
      const proxy = createNvSlideProxyVolume({
        source: activeSource,
        chunkSource: activeChunkSource,
        layerId: null,
        layerName: null,
        window: parseWindow(activeSource.defaultWindow),
        colormap: vol.colormap ?? els.colormap.value,
        opacity: 1,
      })
      await nv.addVolume(proxy)
      nvSlideProxyVolume = proxy
    }
    changed = true
  }
  chunkPlan = null
  lastAdaptiveRequestKey = null
  if (changed) {
    const active = activeStainRuntime()
    if (active) await applyCurrentStainLayerVisibility(active.layerId)
    syncStainLayerTelemetry()
    syncTileLoadingIndicator()
    syncActiveLodIndicator(null)
  }
}

async function ensureNiivueVolumesForCurrentLayout(): Promise<void> {
  if (!nv || nvSlideLayoutActive() || renderCropGeometry) return
  const runtimes = [...stainLayerRuntimes.values()]
  if (runtimes.length > 0) {
    // Mount the active stain runtime first so it occupies NiiVue base slot 0.
    const ordered = runtimes.sort((a, b) =>
      a.layerId === activeStainLayerId
        ? -1
        : b.layerId === activeStainLayerId
          ? 1
          : 0,
    )
    let mountedAny = false
    for (const runtime of ordered) {
      if (runtime.chunkedVolume) continue
      if (runtime.proxyVolume) {
        const proxyIdx = nv.volumes.findIndex(
          (volume) =>
            volume === runtime.proxyVolume ||
            volume.id === runtime.proxyVolume?.id,
        )
        runtime.proxyVolume = null
        if (proxyIdx >= 0) await nv.removeVolume(proxyIdx)
      }
      const layer = stainLayers.find((entry) => entry.id === runtime.layerId)
      const zoom = viewerZoom()
      const minLevel = detailLevelForView(runtime.source, zoom)
      const focusBounds = currentDetailFovBounds(
        runtime.source.shape,
        focusFraction,
        zoom,
      )
      const win = windowForStainRuntime(runtime)
      const created = await mountChunkedVolumeOnNiivue({
        source: runtime.source,
        chunkSource: runtime.chunkSource,
        readSession: runtime.readSession,
        layerId: runtime.layerId,
        layerName: layer?.name ?? null,
        window: win,
        colormap: runtime.colormap,
        opacity: runtime.layerId === activeStainLayerId ? 1 : 0,
        minLevel,
        focusBounds,
      })
      if (!created || nvSlideLayoutActive()) {
        created?.dispose()
        return
      }
      runtime.chunkedVolume = created
      runtime.detailLevel = minLevel
      runtime.lastAdaptiveRequestKey = adaptiveRequestKey(
        minLevel,
        focusFraction,
        focusBounds,
      )
      mountedAny = true
    }
    const active = activeStainRuntime()
    if (active?.chunkedVolume) {
      chunkedVolume = active.chunkedVolume
      chunkPlan = active.chunkedVolume.currentPlan
      currentDetailLevel = active.detailLevel
      lastAdaptiveRequestKey = active.lastAdaptiveRequestKey
      syncVolumeScaleCalibration(active.chunkedVolume.volume, active.source.name)
      applyRenderModeToNv()
      syncActiveLodIndicator(chunkPlan)
      syncCrosshairAppearance()
      if (mountedAny) {
        await applyCurrentStainLayerVisibility(active.layerId)
      }
      nv.drawScene()
      syncStainLayerTelemetry()
    }
    return
  }

  if (
    !chunkedVolume &&
    activeChunkSource &&
    activeReadSession &&
    activeSource &&
    (activeSource.kind === 'omezarr' || activeSource.kind === 'omezarr-mosaic')
  ) {
    if (nvSlideProxyVolume) {
      const proxyIdx = nv.volumes.findIndex(
        (volume) =>
          volume === nvSlideProxyVolume ||
          volume.id === nvSlideProxyVolume?.id,
      )
      nvSlideProxyVolume = null
      if (proxyIdx >= 0) await nv.removeVolume(proxyIdx)
    }
    const zoom = viewerZoom()
    const minLevel = detailLevelForView(activeSource, zoom)
    const focusBounds = currentDetailFovBounds(
      activeSource.shape,
      focusFraction,
      zoom,
    )
    const created = await mountChunkedVolumeOnNiivue({
      source: activeSource,
      chunkSource: activeChunkSource,
      readSession: activeReadSession,
      layerId: null,
      layerName: null,
      window: parseWindow(activeSource.defaultWindow),
      colormap: els.colormap.value,
      opacity: 1,
      minLevel,
      focusBounds,
    })
    if (!created || nvSlideLayoutActive()) {
      created?.dispose()
      return
    }
    chunkedVolume = created
    chunkPlan = created.currentPlan
    currentDetailLevel = minLevel
    lastAdaptiveRequestKey = adaptiveRequestKey(
      minLevel,
      focusFraction,
      focusBounds,
    )
    syncVolumeScaleCalibration(created.volume, activeSource.name)
    applyRenderModeToNv()
    syncActiveLodIndicator(chunkPlan)
    syncCrosshairAppearance()
    nv.drawScene()
  }
}

async function loadStreamedPyramidVolume(
  source: OmezarrSource | OmezarrMosaicSource,
  view: ViewState | null,
  readSession: ZarrReadSession,
  options: StreamedVolumeLoadOptions = {},
): Promise<void> {
  if (!nv) return
  const layer = activeStainLayer()
  const win = options.initialWindow ?? parseWindow(source.defaultWindow)
  const zoom = view
    ? nv.sliceType === SLICE_TYPE.RENDER
      ? view.scale
      : view.pan2D[3]
    : viewerZoom()
  const minLevel = detailLevelForView(source, zoom)
  const focusBounds = currentDetailFovBounds(
    source.shape,
    focusFraction,
    zoom,
  )
  currentDetailLevel = minLevel
  syncBudgetPlanOptions(source)
  activeChunkSource =
    source.kind === 'omezarr'
      ? createOmezarrPyramidSource(source, readSession)
      : createMosaicPyramidSource(source, readSession)
  if (source.planeCache) {
    activeChunkSource = {
      ...activeChunkSource,
      planeCache: source.planeCache,
      onPlaneHit: bytes => observeChunkForAutoWindow(source, bytes),
    }
  }

  // In NVSlide layout (#nv-canvas is visibility: hidden), mount only a 1-voxel
  // geometry proxy instead of an NVChunkedVolume 3D octree, so zero hidden 3D
  // bricks are streamed while preserving exact mm/frac geometry, opacities, and
  // WebMCP state. The full NVChunkedVolume mounts lazily on switching layouts.
  if (nvSlideLayoutActive()) {
    setNvSlideLayout(true)
    const proxy = createNvSlideProxyVolume({
      source,
      chunkSource: activeChunkSource,
      layerId: layer?.id ?? null,
      layerName: layer?.name ?? null,
      window: win,
      colormap: els.colormap.value,
      opacity: options.opacity ?? (layer?.id === activeStainLayerId ? 1 : 0),
    })
    await nv.addVolume(proxy)
    if (readSession.lifetimeSignal.aborted) {
      const idx = nv.volumes.indexOf(proxy)
      if (idx >= 0) await nv.removeVolume(idx)
      return
    }
    chunkedVolume = null
    nvSlideProxyVolume = proxy
    chunkPlan = null
    lastAdaptiveRequestKey = null
    source.defaultWindow = win
    syncVolumeScaleCalibration(proxy, source.name)
    applyRenderModeToNv()
    syncCrosshairAppearance()
    commitAppliedWindow(source, win)
    syncActiveLodIndicator(null)
    return
  }

  nvSlideProxyVolume = null
  const created = await mountChunkedVolumeOnNiivue({
    source,
    chunkSource: activeChunkSource,
    readSession,
    layerId: layer?.id ?? null,
    layerName: layer?.name ?? null,
    window: win,
    colormap: els.colormap.value,
    opacity: options.opacity ?? (layer?.id === activeStainLayerId ? 1 : 0),
    minLevel,
    focusBounds,
  })
  if (!created || readSession.lifetimeSignal.aborted) return
  chunkedVolume = created
  chunkPlan = created.currentPlan
  lastAdaptiveRequestKey = adaptiveRequestKey(
    minLevel,
    focusFraction,
    focusBounds,
  )
  syncVolumeScaleCalibration(created.volume, source.name)
  applyRenderModeToNv()
  syncActiveLodIndicator(chunkPlan)
  syncCrosshairAppearance()
  nv.drawScene()
  syncNvSlideView()
}

async function loadOmezarrVolume(
  source: OmezarrSource,
  view: ViewState | null,
  readSession: ZarrReadSession,
  options: StreamedVolumeLoadOptions = {},
): Promise<void> {
  return loadStreamedPyramidVolume(source, view, readSession, options)
}

async function loadMosaicVolume(
  source: OmezarrMosaicSource,
  view: ViewState | null,
  readSession: ZarrReadSession,
  options: StreamedVolumeLoadOptions = {},
): Promise<void> {
  return loadStreamedPyramidVolume(source, view, readSession, options)
}

async function loadOmezarrRenderCrop(
  source: OmezarrSource,
  geometry: ExportGeometry,
  readSession: ZarrReadSession,
): Promise<void> {
  if (!nv) return
  nvSlideView?.update({ kind: 'hidden' })
  const level = geometry.level
  if (!level) throw new Error('The 3D current FOV has no pyramid level')
  currentDetailLevel = level.level
  activeChunkSource = null
  const { volume, plan } = createOmezarrRenderCropVolume(
    source,
    geometry,
    readSession,
  )
  await nv.loadVolumes([volume])
  chunkPlan = plan
  syncActiveLodIndicator(plan)
  nv.drawScene()
}

interface ReloadOptions {
  reloadSource?: boolean
  preserveView?: boolean
  view?: ViewState | null
  signal?: AbortSignal
  dispatchEpoch?: number
  targetLayerId?: string | null
  targetStoreUrls?: readonly string[]
  targetLayerName?: string
  onRuntimeCreated?: (runtime: StainLayerRuntime) => void
}

function reloadVolume(options: ReloadOptions = {}): Promise<void> {
  const dispatchEpoch = options.dispatchEpoch ?? sceneEpoch
  const dispatchSceneSignal = sceneAbortController.signal
  const targetLayerId =
    options.targetLayerId !== undefined
      ? options.targetLayerId
      : activeStainLayerId
  const targetStoreUrls =
    options.targetStoreUrls !== undefined
      ? [...options.targetStoreUrls]
      : currentStoreUrls()
  const targetLayerName = options.targetLayerName ?? activeStainLayer()?.name
  const requestState = {
    requestedBaseLevel,
    fixedZarrLevel,
    shouldInitializeCustomSource,
  }
  return reloadQueue
    .run(async (signal) => {
      if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) return
      requestedBaseLevel = requestState.requestedBaseLevel
      fixedZarrLevel = requestState.fixedZarrLevel
      shouldInitializeCustomSource = requestState.shouldInitializeCustomSource
      const signals: AbortSignal[] = [signal, dispatchSceneSignal]
      if (options.signal) signals.push(options.signal)
      await performReloadVolume(
        {
          ...options,
          dispatchEpoch,
          targetLayerId,
          targetStoreUrls,
          targetLayerName,
        },
        AbortSignal.any(signals),
      )
    })
    .then(() => undefined)
}

async function performReloadVolume(
  options: ReloadOptions,
  taskSignal: AbortSignal,
): Promise<void> {
  if (!nv) return
  await disposeOrphanStainRuntimes()
  if (taskSignal.aborted) return
  const firstVolume = !activeSource
  const dispatchEpoch = options.dispatchEpoch ?? sceneEpoch
  const targetLayerId =
    options.targetLayerId !== undefined
      ? options.targetLayerId
      : activeStainLayerId
  const targetStoreUrls =
    options.targetStoreUrls !== undefined
      ? [...options.targetStoreUrls]
      : currentStoreUrls()
  const isSuperseded = (): boolean =>
    taskSignal.aborted ||
    dispatchEpoch !== sceneEpoch ||
    (targetLayerId !== null &&
      !stainLayers.some((layer) => layer.id === targetLayerId))
  if (isSuperseded()) return
  clearExternalSlide()
  activeEmVolumeName = null
  activeEmVolumeSource = null
  stats = freshStats()
  let view = options.view !== undefined ? options.view : null
  const cropGeometry = renderCropGeometry
  const nextReadSession = new ZarrReadSession(taskSignal)
  let mountedVolume: NVChunkedVolume | null = null
  let mountedProxy: NVImage | null = null
  suppressAdaptiveEvents = true
  const reportsLoad = Boolean(options.reloadSource) || firstVolume
  const layerName = options.targetLayerName ?? activeStainLayer()?.name
  if (reportsLoad) {
    status(`Reading ${layerName ? `${layerName} ` : ''}OME-Zarr metadata…`, {
      progress: null,
      background: downloadInProgress,
    })
  }
  try {
    if (options.reloadSource) {
      nvSlideView?.update(
        nvSlideLayoutActive()
          ? { kind: 'unavailable', reason: 'Loading the volume…' }
          : { kind: 'hidden' },
      )
    }
    if (options.reloadSource && targetLayerId) {
      await removeStainLayerRuntime(targetLayerId)
    }
    if (isSuperseded()) {
      nextReadSession.abort('OME-Zarr reload superseded')
      return
    }
    if (options.reloadSource || !activeSource) {
      activeSource = null
      chunkedVolume = null
      activeChunkSource = null
      activeReadSession = null
      currentDetailLevel = null
      lastAdaptiveRequestKey = null
      autoWindowSession = null
      els.autoContrast.disabled = true
      chunkPlan = null
      syncDownloadControl()
      const source = await loadActiveSource(
        nextReadSession,
        targetStoreUrls,
        targetLayerId,
      )
      if (isSuperseded()) {
        nextReadSession.abort('OME-Zarr reload superseded')
        return
      }
      activeReadSession = nextReadSession
      activeSource = source
      syncZarrLevelControl()
      prepareAutoWindow(source)
      if (cropGeometry?.level && source.kind === 'omezarr') {
        const level = source.levels[cropGeometry.level.level]
        if (!level) {
          throw new Error(
            `OME-Zarr level ${cropGeometry.level.level} for the 3D current FOV is unavailable`,
          )
        }
        renderCropGeometry = { ...cropGeometry, level }
      }
    } else {
      activeReadSession = nextReadSession
    }
    if (!activeSource) {
      throw new Error('No active source selected')
    }
    // Metadata reads can take long enough for the user to move the crosshair.
    // Preserve the newest camera state immediately before swapping volumes,
    // rather than restoring the stale state captured when the reload started.
    if (options.view === undefined && options.preserveView) view = captureView()
    syncCrosshairVisibility()
    const needsRenderCrop =
      activeSource.kind === 'omezarr' &&
      Boolean(renderCropGeometry) &&
      nv.sliceType === SLICE_TYPE.RENDER
    if (needsRenderCrop || !targetLayerId) {
      await disposeChunkedVolume()
      activeReadSession = nextReadSession
    } else if (stainLayerRuntimes.size === 0 && nv.volumes.length > 0) {
      await nv.removeAllVolumes()
    }
    if (isSuperseded()) {
      nextReadSession.abort('OME-Zarr reload superseded')
      return
    }
    if (activeSource.kind === 'omezarr') {
      if (needsRenderCrop && renderCropGeometry) {
        await loadOmezarrRenderCrop(
          activeSource,
          renderCropGeometry,
          nextReadSession,
        )
      } else {
        await loadOmezarrVolume(activeSource, view, nextReadSession)
        mountedVolume = chunkedVolume
        mountedProxy = nvSlideProxyVolume
      }
    } else if (activeSource.kind === 'omezarr-mosaic') {
      renderCropGeometry = null
      await loadMosaicVolume(activeSource, view, nextReadSession)
      mountedVolume = chunkedVolume
      mountedProxy = nvSlideProxyVolume
    } else {
      chunkPlan = createChunkPlan(activeSource)
      await nv.loadVolumes([createStreamingVolume(activeSource)])
      syncActiveLodIndicator(chunkPlan)
    }
    if (isSuperseded()) {
      nextReadSession.abort('OME-Zarr reload superseded')
      if (mountedVolume) {
        mountedVolume.dispose()
        const idx = nv.volumes.indexOf(mountedVolume.volume)
        if (idx >= 0) await nv.removeVolume(idx)
        if (chunkedVolume === mountedVolume) {
          chunkedVolume = null
          activeChunkSource = null
        }
      }
      if (mountedProxy) {
        const idx = nv.volumes.indexOf(mountedProxy)
        if (idx >= 0) await nv.removeVolume(idx)
        if (nvSlideProxyVolume === mountedProxy) {
          nvSlideProxyVolume = null
          activeChunkSource = null
        }
      }
      return
    }
    restoreView(view)
    if (firstVolume) {
      for (const panel of document.querySelectorAll<HTMLDetailsElement>('#navigationPanel, #displayPanel')) panel.open = true
    }
    if (
      targetLayerId &&
      activeChunkSource &&
      (chunkedVolume || nvSlideProxyVolume || nvSlideLayoutActive()) &&
      (activeSource.kind === 'omezarr' || activeSource.kind === 'omezarr-mosaic')
    ) {
      const runtime: StainLayerRuntime = {
        layerId: targetLayerId,
        source: activeSource,
        readSession: nextReadSession,
        chunkedVolume,
        proxyVolume: nvSlideProxyVolume,
        chunkSource: activeChunkSource,
        detailLevel: currentDetailLevel ?? activeSource.baseLevel,
        lastAdaptiveRequestKey,
        colormap: chunkedVolume?.volume.colormap ?? els.colormap.value,
      }
      stainLayerRuntimes.set(targetLayerId, runtime)
      options.onRuntimeCreated?.(runtime)
      activateStainRuntime(runtime)
      await applyCurrentStainLayerVisibility(targetLayerId)
      syncStainLayerTelemetry()
    }
    applyLayout()
    syncViewControls()
    els.emptyState.hidden = true
    if (reportsLoad && !downloadInProgress) {
      const level = currentDetailLevel ?? (activeSource.kind === 'synthetic' ? null : activeSource.baseLevel)
      const transformNote =
        activeSource.kind !== 'synthetic' && activeSource.transformNotice
          ? ` · ${activeSource.transformNotice}`
          : ''
      status(
        `${layerName ?? activeSource.name} loaded · ${activeSource.shape.join(' × ')} ${activeSource.dtype}` +
          (level !== null ? ` · L${level}` : '') +
          transformNote,
        { background: downloadInProgress },
      )
    }
  } catch (err) {
    if (isSuperseded()) {
      nextReadSession.abort('OME-Zarr reload superseded')
      if (mountedVolume) {
        mountedVolume.dispose()
        const idx = nv.volumes.indexOf(mountedVolume.volume)
        if (idx >= 0) await nv.removeVolume(idx)
        if (chunkedVolume === mountedVolume) {
          chunkedVolume = null
          activeChunkSource = null
        }
      }
      if (mountedProxy) {
        const idx = nv.volumes.indexOf(mountedProxy)
        if (idx >= 0) await nv.removeVolume(idx)
        if (nvSlideProxyVolume === mountedProxy) {
          nvSlideProxyVolume = null
          activeChunkSource = null
        }
      }
      if (options.signal?.aborted) throw options.signal.reason
      return
    }
    nextReadSession.abort('OME-Zarr reload failed')
    const errorMessage = formatOmezarrLoadError(err, targetStoreUrls[0])
    const failureNotice = `Could not load the volume: ${errorMessage}`
    if (!activeSource) {
      chunkedVolume = null
      activeChunkSource = null
      activeReadSession = null
      currentDetailLevel = null
      lastAdaptiveRequestKey = null
      chunkPlan = null
      setVisibleLevel(null)
    }
    if (nvSlideLayoutActive()) {
      nvSlideView?.update({
        kind: 'unavailable',
        reason: failureNotice,
      })
    }
    if (currentSourceKind() === 'omezarr') {
      els.activeLevel.value = 'unavailable'
      els.activeLevel.title = 'The OME-Zarr volume did not load'
    }
    status(failureNotice, { error: true, background: downloadInProgress })
  } finally {
    suppressAdaptiveEvents = false
    syncDownloadControl()
    syncZarrLevelControl()
    if (isSuperseded()) {
      deferredAdaptiveLod = false
      deferredAdaptiveFocusMoved = false
    } else flushDeferredAdaptiveLod()
  }
}

async function main(): Promise<void> {
  initControlsFromUrl(await takeInitialShare())
  updateUrlFromControls()
  syncStatsVisibility()

  const initialLayout = selectedLayoutConfig()
  const initialNiiVueLayout = initialLayout.niivue
  nv = new NiiVue({
    backend: BACKEND,
    backgroundColor: [0.02, 0.03, 0.03, 1],
    isColorbarVisible: true,
    is3DCrosshairVisible: els.showCrosshair.checked,
    isCrossLinesVisible: false,
    isRulerVisible: els.showScaleBar.checked,
    crosshairWidth: 0.5,
    primaryDragMode: DRAG_MODE.crosshairPan,
    sliceType: initialNiiVueLayout.sliceType,
    showRender: initialNiiVueLayout.showRender,
    multiplanarType: initialNiiVueLayout.multiplanarType,
    isEqualSize: initialNiiVueLayout.isEqualSize,
    customLayout: initialNiiVueLayout.customLayout,
    maxTextureDimension3D: STREAMING_CHUNK_EDGE,
    maxChunkResidencyBytes: DEFAULT_RESIDENCY_BYTES,
  })
  registerEmLoaders(nv)
  await nv.attachToCanvas(els.canvas)
  automation.registerViewer('main', createNiivueAdapter(nv, {
    tabs: {
      list: () => LAYOUT_IDS.map(id => ({ id: `layout-${id}`, label: `Layout ${id}`, active: Number(els.layout.value) === id })),
      select: id => {
        els.layout.value = id.slice('layout-'.length)
        void applyLayoutControl()
          .then(() => syncViewControls())
          .catch(reportViewerActionError)
      },
    },
    regions: { list: () => currentMeasurements() },
  }))
  nvSlideView = mountNvSlideView(
    els.nvslideView,
    {
      onCrosshairChange: applyNvSlideCrosshair,
      onMeasurementCreate: addNvSlideMeasurement,
      onMeasurementRemove: removeMeasurement,
      onPlanesReady: source => {
        if (source === activeChunkSource && activeSource && activeSource.kind !== 'synthetic' &&
            autoWindowSession?.source === activeSource) {
          observeChunkForAutoWindow(activeSource)
        }
      },
      onActivePaneChange: () => {
        syncDownloadControl()
        if (nvSlideLayoutActive()) syncActiveLodIndicator(null)
      },
    },
    initialSharedSettings?.nvSlideNavigation ?? null,
  )
  syncNvSlideView()
  syncCrosshairVisibility()
  els.canvas.addEventListener('pointerdown', () => {
    els.canvas.focus({ preventScroll: true })
  })
  els.canvas.addEventListener('contextmenu', handleMeasurementContextMenu)
  els.canvas.addEventListener('wheel', handleWheelZoom, {
    capture: true,
    passive: false,
  })
  nv.addEventListener('change', (event) => {
    if (event.detail.property === 'pan2Dxyzmm') {
      const focusMoved = lodFocusTracksInteraction('pan') && syncFocusFromPan()
      syncCrosshairAppearance()
      syncViewControls()
      syncDownloadControl()
      scheduleAdaptiveLod(focusMoved)
      syncNvSlideView()
    } else if (event.detail.property === 'scaleMultiplier') {
      syncCrosshairAppearance()
      syncViewControls()
      syncDownloadControl()
      scheduleAdaptiveLod()
      syncNvSlideView()
    } else if (event.detail.property === 'renderPan') {
      syncViewControls()
    }
  })
  nv.addEventListener('annotationChanged', (event) => {
    const { added, updated, removed } = event.detail
    const measurements = measurementAnnotations()
    const changedIds = added.length > 0 ? added : updated
    if (changedIds.length > 0) {
      const lastId = changedIds[changedIds.length - 1]
      const lastAnnotation = measurements.find((annotation) => annotation.id === lastId)
      const measured = lastAnnotation ? annotationToMeasurement(lastAnnotation) : null
      if (measured) {
        els.measurementStatus.value = `${formatMeasuredDistance(measured.distance)} · right-click to remove`
        els.clearMeasurements.disabled = false
        syncNvSlideView()
        return
      }
    }
    if (removed.length > 0 || updated.length > 0 || added.length > 0) {
      els.clearMeasurements.disabled = measurements.length === 0
      if (measurements.length === 0) {
        els.measurementStatus.value =
          els.interactionTool.getAttribute('aria-pressed') === 'true'
            ? 'drag across a structure'
            : 'crosshair movement active'
      } else {
        const latest = annotationToMeasurement(measurements[measurements.length - 1])
        if (latest) {
          els.measurementStatus.value = `${formatMeasuredDistance(latest.distance)} · right-click to remove`
        }
      }
      syncNvSlideView()
    }
  })
  nv.addEventListener('locationChange', () => {
    syncAxialSliceControl()
    syncPrototypeStreamingState()
    scheduleAdaptiveLod(true)
    syncNvSlideView()
  })

  let pageUnloading = false
  const captureExampleRollbackContext = (): ExampleRollbackContext => {
    const snapshot = snapshotStainLayers(stainLayers, activeStainLayerId)
    const customUrls = customStoreUrls()
    // Prioritize the actually displayed non-stain source (EM volume or external 2D slide)
    // even when older stain-layer descriptors remain in `stainLayers`.
    let nonStainScene: NonStainSceneSnapshot | null = null
    if (activeEmVolumeSource) {
      nonStainScene = {
        kind: 'em',
        input: Array.isArray(activeEmVolumeSource.input)
          ? [...activeEmVolumeSource.input]
          : activeEmVolumeSource.input,
        label: activeEmVolumeSource.label,
      }
    } else if (externalSlideActive && activeExternalSlideSource) {
      nonStainScene = {
        kind: 'slide',
        input: Array.isArray(activeExternalSlideSource.input)
          ? [...activeExternalSlideSource.input]
          : activeExternalSlideSource.input,
        label: activeExternalSlideSource.label,
      }
    } else if (snapshot.layers.length === 0 && activeSource) {
      const urls = currentStoreUrls()
      if (urls.length > 0) {
        nonStainScene = {
          kind: 'omezarr',
          storeUrls: [...urls],
          name: activeSource.name,
        }
      }
    }
    const hadPriorLoadedScene =
      stainLayerRuntimes.size > 0 ||
      activeSource !== null ||
      nonStainScene !== null
    return {
      snapshot,
      agentRoots: new Map(agentLayerRoots),
      ui: {
        source: els.source.value,
        customName: els.customStainName.value,
        customUrls,
      },
      hadPriorLoadedScene,
      nonStainScene,
    }
  }

  const exampleSelector = createExampleSelector({
    examples,
    async onLoad(example, { signal, assertCurrent }) {
      assertCurrent()
      activeExampleSwitches += 1
      try {
        const switchControlEditRevision = exampleControlEditRevision
        const switchSceneTakeoverRevision = exampleSceneTakeoverRevision
        sceneEpoch += 1
        const switchEpoch = sceneEpoch
        sceneAbortController.abort('Example switched')
        sceneAbortController = new AbortController()
        const dispatchSceneSignal = sceneAbortController.signal

        let completed = false
        await reloadQueue.run(async (queueSignal) => {
          const isSupersededByNewScene = (): boolean =>
            pageUnloading ||
            switchEpoch !== sceneEpoch ||
            exampleSceneTakeoverRevision !== switchSceneTakeoverRevision
          const shouldPreserveFormControls = (): boolean =>
            exampleControlEditRevision !== switchControlEditRevision
          const hadInheritedRollback = activeExampleRollback !== null
          const rollbackContext =
            activeExampleRollback ?? captureExampleRollbackContext()
          activeExampleRollback = rollbackContext
          const previousSnapshot = rollbackContext.snapshot
          const previousAgentRoots = rollbackContext.agentRoots
          const previousUi = rollbackContext.ui
          const hadPriorLoadedScene = rollbackContext.hadPriorLoadedScene
          const replacementSignal = AbortSignal.any([
            queueSignal,
            dispatchSceneSignal,
            signal,
          ])
          const restoreSignal = AbortSignal.any([
            queueSignal,
            dispatchSceneSignal,
          ])

          const applyLayerState = (
            nextLayers: StainLayer[],
            nextActiveLayerId: string | null,
            { restoring }: { restoring: boolean },
          ): void => {
            stainLayerRuntimeLoads.clear()
            agentLayerRoots.clear()
            if (restoring) {
              for (const layer of nextLayers) {
                const root = previousAgentRoots.get(layer.id)
                if (root !== undefined) agentLayerRoots.set(layer.id, root)
              }
            }
            stainLayers = nextLayers
            activeStainLayerId = nextActiveLayerId
            // Keep existing annotations/measurements intact until replacement load commits.
            resetRenderCropForSourceChange({ clearMeasurements: false })
            fixedZarrLevel = null
            requestedBaseLevel = null
            shouldInitializeCustomSource = true
            const preserveControls = restoring && shouldPreserveFormControls()
            if (!preserveControls) {
              if (
                restoring &&
                (nextLayers.length === 0 ||
                  rollbackContext.nonStainScene?.kind === 'em' ||
                  rollbackContext.nonStainScene?.kind === 'slide')
              ) {
                els.source.value = previousUi.source
                if (previousUi.source === 'custom') {
                  els.customStainName.value = previousUi.customName
                  setCustomStoreUrls(previousUi.customUrls)
                }
              }
              if (
                !restoring ||
                (rollbackContext.nonStainScene?.kind !== 'em' &&
                  rollbackContext.nonStainScene?.kind !== 'slide')
              ) {
                syncControlsToActiveLayer()
              } else {
                renderSelectedDandiStores()
                syncSourceControls()
              }
            } else {
              renderSelectedDandiStores()
              syncSourceControls()
            }
            renderStainLayers()
            syncDandiGroupActions()
            updateUrlFromControls()
          }

          const disposeCurrentVolumes = async (): Promise<void> => {
            stainLayerSceneMutationDepth++
            try {
              await waitForAdaptiveLodIdle()
              clearExternalSlide()
              activeEmVolumeName = null
              activeEmVolumeSource = null
              if (
                stainLayerRuntimes.size > 0 ||
                activeSource !== null ||
                (nv !== null && nv.volumes.length > 0)
              ) {
                await disposeChunkedVolume()
              }
            } finally {
              stainLayerSceneMutationDepth--
              flushDeferredAdaptiveLod()
            }
          }

          const restoreSnapshotVolumes = async (
            previous: StainLayerSnapshot,
          ): Promise<void> => {
            stainLayerSceneMutationDepth++
            try {
              const restoreLayer = previous.activeLayerId
                ? (previous.layers.find(
                    (layer) => layer.id === previous.activeLayerId,
                  ) ?? null)
                : null
              const nonStain = rollbackContext.nonStainScene
              if (
                nonStain &&
                (nonStain.kind === 'em' || nonStain.kind === 'slide') &&
                hadPriorLoadedScene
              ) {
                if (nonStain.kind === 'em') {
                  await performOpenEmVolumeFromSource(nonStain.input, nonStain.label, {
                    preserveAnnotations: true,
                    signal: restoreSignal,
                  })
                } else {
                  await performOpenExternalSlideSource(
                    nonStain.input,
                    nonStain.label,
                    restoreSignal,
                  )
                }
              } else if (restoreLayer && hadPriorLoadedScene) {
                await performReloadVolume(
                  {
                    reloadSource: true,
                    preserveView: false,
                    dispatchEpoch: switchEpoch,
                    targetLayerId: restoreLayer.id,
                    targetStoreUrls: restoreLayer.storeUrls,
                    targetLayerName: restoreLayer.name,
                  },
                  restoreSignal,
                )
              } else if (nonStain?.kind === 'omezarr' && hadPriorLoadedScene) {
                await performReloadVolume(
                  {
                    reloadSource: true,
                    preserveView: false,
                    dispatchEpoch: switchEpoch,
                    targetLayerId: null,
                    targetStoreUrls: nonStain.storeUrls,
                    targetLayerName: nonStain.name,
                  },
                  restoreSignal,
                )
              } else {
                activeSource = null
                chunkPlan = null
                syncZarrLevelControl()
                syncActiveLodIndicator(null)
                syncDownloadControl()
                showEmptyState(emptySourceMessage())
              }
            } finally {
              stainLayerSceneMutationDepth--
              flushDeferredAdaptiveLod()
            }
          }

          try {
            // If cancelled before entering the serialized switch after aborting the prior
            // scene signal, restore the prior scene cleanly so its read session stays live.
            if (signal.aborted) {
              if (
                !isSupersededByNewScene() &&
                (hadInheritedRollback || hadPriorLoadedScene)
              ) {
                try {
                  await disposeCurrentVolumes()
                  if (!isSupersededByNewScene()) {
                    applyLayerState(
                      previousSnapshot.layers,
                      previousSnapshot.activeLayerId,
                      { restoring: true },
                    )
                    await restoreSnapshotVolumes(previousSnapshot)
                  }
                } catch {
                  // Best-effort restore must not mask cancellation.
                }
              }
              assertCurrent()
              return
            }

            await switchStainLayersAtomically({
              currentLayers: stainLayers,
              currentActiveLayerId: activeStainLayerId,
              rollbackSnapshot: previousSnapshot,
              next: {
                name: example.label,
                source: 'custom',
                storeUrls: [example.sourceUrl],
              },
              assertCurrent: () => {
                assertCurrent()
                if (isSupersededByNewScene()) {
                  throw new DOMException('Example load superseded', 'AbortError')
                }
              },
              applyLayers: applyLayerState,
              disposeVolumes: disposeCurrentVolumes,
              loadReplacement: async (layer) => {
                stainLayerSceneMutationDepth++
                try {
                  await performReloadVolume(
                    {
                      reloadSource: true,
                      preserveView: false,
                      signal: replacementSignal,
                      dispatchEpoch: switchEpoch,
                      targetLayerId: layer.id,
                      targetStoreUrls: layer.storeUrls,
                      targetLayerName: layer.name,
                    },
                    replacementSignal,
                  )
                } finally {
                  stainLayerSceneMutationDepth--
                  flushDeferredAdaptiveLod()
                }
                assertCurrent()
                const runtime = stainLayerRuntimes.get(layer.id) ?? null
                if (!runtime) {
                  throw new Error('The example volume did not load. Please retry.')
                }
                await waitForStainLayerUploads(replacementSignal)
                assertCurrent()
                if (stats.failures > 0) {
                  throw new Error(
                    'Some example image chunks failed to load. Please retry.',
                  )
                }
                return runtime
              },
              onCommitted: () => {
                clearMeasurements()
                nv?.clearAnnotations()
                els.measurementStatus.value =
                  els.interactionTool.getAttribute('aria-pressed') === 'true'
                    ? 'drag across a structure'
                    : 'crosshair movement active'
                els.clearMeasurements.disabled = true
                if (activeExampleRollback === rollbackContext) {
                  activeExampleRollback = null
                }
              },
              isSupersededByNewScene,
              restorePrevious: restoreSnapshotVolumes,
            })
            completed = true
          } finally {
            // If superseded by a new scene load, dispose any uncommitted example runtime
            // before reloadQueue yields to the superseding load so no orphan volume remains.
            if (isSupersededByNewScene() && !pageUnloading) {
              try {
                await disposeOrphanStainRuntimes()
              } catch {
                // Best-effort cleanup.
              }
            }
            if (
              !isSupersededByNewScene() &&
              activeExampleRollback === rollbackContext
            ) {
              activeExampleRollback = null
            }
          }
        })
        assertCurrent()
        if (!completed) {
          throw new DOMException('Example load superseded', 'AbortError')
        }
      } finally {
        activeExampleSwitches = Math.max(0, activeExampleSwitches - 1)
      }
    },
  })
  cancelActiveExample = () => exampleSelector.cancel()
  els.source.closest('label')?.before(exampleSelector)
  exampleSelector.addEventListener('nd-example-status', (event) => {
    const { state, message, error } = (event as CustomEvent<{
      state: string
      message: string
      error: boolean
    }>).detail
    // The ready description stays beside the selector; the footer keeps the load result.
    if (state === 'ready') {
      technicalLog.log(message, 'info')
      if (statusBusy && !statusBackground) status('Example loaded')
    }
    else if (state === 'loading') {
      status(message, { progress: null, onCancel: () => exampleSelector.cancel() })
    } else status(message, { error })
  })
  window.addEventListener(
    'pagehide',
    () => {
      pageUnloading = true
      cancelActiveExample = null
      exampleSelector.destroy()
    },
    { once: true },
  )
  for (const input of [
    els.source,
    els.nextbrainCollection,
    els.nextbrainSubject,
    els.zarrUrl,
    els.customStainName,
    els.dandisetId,
    els.dandiVersion,
  ]) {
    input.addEventListener('input', () => cancelExampleForControlEdit())
  }
  els.nextbrainCollection.addEventListener('change', () => {
    cancelExampleForControlEdit()
    populateNextbrainSubjects(els.nextbrainCollection.value)
  })
  els.nextbrainSubject.addEventListener('change', () => {
    cancelExampleForControlEdit()
  })

  els.source.addEventListener('change', () => {
    fixedZarrLevel = null
    shouldInitializeCustomSource = true
    requestedBaseLevel = null
    activeStainLayerId = null
    if (els.source.value === 'custom') {
      els.customStainName.value = ''
      setCustomStoreUrls([])
    }
    if (els.source.value === 'local') {
      syncLocalMountOptions()
      void localMounts.restore().then(syncLocalMountOptions).catch(() => {})
    }
    const willLoadNewScene = currentStoreUrls().length > 0
    if (willLoadNewScene) {
      cancelExampleForSceneLoad({ replaceScene: true })
      activeStainLayerId = null
      resetRenderCropForSourceChange()
    } else {
      cancelExampleForControlEdit()
      if (!activeExampleRollback) resetRenderCropForSourceChange()
    }
    renderStainLayers()
    setDefaultWindowForSelectedSource()
    syncSourceControls()
    updateUrlFromControls()
    if (!willLoadNewScene) {
      showEmptyState(emptySourceMessage())
      return
    }
    reloadVolume({ reloadSource: true }).catch(reportViewerActionError)
  })

  let localScanEpoch = 0
  let localScanController: AbortController | null = null
  let scannedMountAlias = ''
  let scannedMountId: number | undefined

  function clearLocalStoreSelection(placeholder = 'Scan a mounted folder…'): void {
    scannedMountAlias = ''
    scannedMountId = undefined
    els.localStoreSelect.replaceChildren(new Option(placeholder, ''))
    els.localStoreSelect.disabled = true
  }

  function disposeDetachedLocalVolume(): void {
    if (!activeSource || !isLocalStoreUrl(activeSource.sourceUrl)) return
    if (localStoreRegistry.has(activeSource.sourceUrl)) return
    sceneEpoch += 1
    sceneAbortController.abort()
    sceneAbortController = new AbortController()
    activeReadSession?.abort('Local folder unmounted')
    activeReadSession = null
    activeSource = null
    chunkPlan = null
    void disposeChunkedVolume().catch(reportViewerActionError)
    syncZarrLevelControl()
    syncActiveLodIndicator(null)
    syncDownloadControl()
    showEmptyState(emptySourceMessage())
  }

  function pruneDetachedLocalStores(): void {
    for (const [id, entry] of [...localStoreRegistry.entries()]) {
      if (!localMounts.getActive(entry.mountAlias)) {
        localStoreRegistry.delete(id)
      }
    }
    if (scannedMountAlias) {
      const current = localMounts.getActive(scannedMountAlias)
      if (!current || current.info.mountId !== scannedMountId) {
        localScanController?.abort()
        localScanController = null
        localScanEpoch += 1
        clearLocalStoreSelection()
      }
    }
    disposeDetachedLocalVolume()
  }

  function syncLocalMountOptions(): void {
    const prev = els.localMountSelect.value
    const entries = localMounts.entries()
    els.localMountSelect.replaceChildren()
    if (!entries.length) {
      els.localMountSelect.append(new Option('Mount a folder to browse…', ''))
      els.scanLocalZarr.disabled = true
      pruneDetachedLocalStores()
      return
    }
    for (const entry of entries) {
      const value = entry.state === 'mounted' ? `alias:${entry.alias}` : `saved:${entry.savedId ?? ''}`
      const suffix = entry.state === 'mounted' ? '' : ' (reconnect)'
      els.localMountSelect.append(new Option(`${entry.label}${suffix}`, value))
    }
    if (prev && [...els.localMountSelect.options].some((option) => option.value === prev)) {
      els.localMountSelect.value = prev
    } else {
      els.localMountSelect.selectedIndex = 0
    }
    els.scanLocalZarr.disabled = false
    pruneDetachedLocalStores()
    if (scannedMountAlias && els.localMountSelect.value !== `alias:${scannedMountAlias}`) {
      localScanController?.abort()
      localScanController = null
      localScanEpoch += 1
      clearLocalStoreSelection()
    }
  }

  async function scanLocalMountAlias(alias: string): Promise<void> {
    const active = localMounts.getActive(alias)
    if (!active) {
      clearLocalStoreSelection()
      status('Selected local folder is not mounted.', { error: true })
      return
    }
    localScanController?.abort()
    const controller = new AbortController()
    localScanController = controller
    const epoch = ++localScanEpoch
    const expectedMountId = active.info.mountId
    const label = active.info.label

    status(`Scanning ${label} for OME-Zarr stores…`)
    let groups: (DiscoveredLocalZarrGroup[] & { truncated?: boolean })
    try {
      groups = active.handle
        ? await discoverLocalOmezarrGroups(active.handle, { signal: controller.signal })
        : active.tree
          ? await discoverFileListOmezarrGroups(active.tree, { signal: controller.signal })
          : Object.assign([], { truncated: false })
    } catch (error) {
      if (controller.signal.aborted || epoch !== localScanEpoch) return
      throw error
    }
    if (controller.signal.aborted || epoch !== localScanEpoch) return
    const current = localMounts.getActive(alias)
    if (!current || current.info.mountId !== expectedMountId) return
    if (els.localMountSelect.value !== `alias:${alias}`) return

    for (const [id, entry] of [...localStoreRegistry.entries()]) {
      if (entry.mountAlias === alias) localStoreRegistry.delete(id)
    }
    els.localStoreSelect.replaceChildren()
    if (!groups.length) {
      scannedMountAlias = alias
      scannedMountId = expectedMountId
      els.localStoreSelect.append(new Option('No OME-Zarr groups found in this folder', ''))
      els.localStoreSelect.disabled = true
      const limitNote = groups.truncated ? ' (scan stopped at depth 3; mount a deeper subfolder)' : ''
      status(`No OME-Zarr volumes found in ${label}${limitNote}`, { error: true })
      return
    }
    for (const group of groups) {
      const store: zarr.AsyncReadable = group.handle
        ? new DirectoryHandleZarrStore(group.handle)
        : new FileListZarrStore(current.tree!, group.path)
      const id = registerLocalZarrStore(group.label, store, alias)
      els.localStoreSelect.append(new Option(group.label, id))
    }
    scannedMountAlias = alias
    scannedMountId = expectedMountId
    els.localStoreSelect.selectedIndex = 0
    els.localStoreSelect.disabled = false
    const limitNote = groups.truncated ? ' (scan limit reached; mount a deeper subfolder for more)' : ''
    status(
      `Found ${groups.length} local OME-Zarr ${groups.length === 1 ? 'volume' : 'volumes'} in ${label}${limitNote}. Press Load volume.`,
    )
  }

  els.localMountSelect.addEventListener('change', () => {
    localScanController?.abort()
    localScanController = null
    localScanEpoch += 1
    clearLocalStoreSelection()
  })

  localMounts.onChange(() => {
    syncLocalMountOptions()
  })
  syncLocalMountOptions()
  if (els.source.value === 'local') {
    void localMounts.restore().then(syncLocalMountOptions).catch(() => {})
  }

  els.pickLocalZarr.addEventListener('click', () => {
    void (async () => {
      const mounted = await localMounts.mount({ remember: false })
      if (!mounted) return
      syncLocalMountOptions()
      els.localMountSelect.value = `alias:${mounted.alias}`
      await scanLocalMountAlias(mounted.alias)
    })().catch(reportViewerActionError)
  })

  els.scanLocalZarr.addEventListener('click', () => {
    void (async () => {
      const choice = els.localMountSelect.value
      if (!choice) return
      let alias = ''
      if (choice.startsWith('alias:')) {
        alias = choice.slice('alias:'.length)
      } else if (choice.startsWith('saved:')) {
        const mounted = await localMounts.reconnect(choice.slice('saved:'.length))
        alias = mounted.alias
        syncLocalMountOptions()
        els.localMountSelect.value = `alias:${alias}`
      }
      if (alias) await scanLocalMountAlias(alias)
    })().catch(reportViewerActionError)
  })
  els.layout.addEventListener('change', () => {
    updateUrlFromControls()
    applyLayoutControl().catch(reportViewerActionError)
  })
  els.zoom.addEventListener('input', updateZoomSelection)
  els.zarrLevel.addEventListener('change', () => {
    applyZarrLevelControl().catch(reportViewerActionError)
  })
  els.scrollZoomSpeed.addEventListener('input', syncScrollZoomSpeed)
  els.budgetPlan.addEventListener('change', () => {
    applyBudgetPlanControl().catch(reportViewerActionError)
  })
  els.detailBudget.addEventListener('input', syncDetailBudget)
  els.detailBudget.addEventListener('change', () => {
    applyDetailBudget().catch(reportViewerActionError)
  })
  els.zoom.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    applyZoomControl()
  })
  els.applyZoom.addEventListener('click', applyZoomControl)
  els.axialSlice.addEventListener('input', applyAxialSliceControl)
  document.addEventListener('keydown', handleAxialSliceKeys, { capture: true })
  for (const control of els.pan) {
    control.addEventListener('input', applyPanControls)
  }
  els.colormap.addEventListener('change', () => {
    applyColormap().catch(reportViewerActionError)
  })
  els.renderMode.addEventListener('change', () => {
    applyRenderModeControl().catch(reportViewerActionError)
  })
  els.externalSlideSelect.addEventListener('change', () => {
    const index = Number(els.externalSlideSelect.value)
    if (!externalSlideController || !Number.isInteger(index)) return
    status(`Switching to slide ${index + 1}…`, { progress: null })
    externalSlideController
      .selectCandidate(index)
      .then((session) => {
        syncExternalSlideSelector(session.candidates, session.activeIndex)
        status(
          `${slideKindLabel(session.kind)} loaded · ${session.activeLabel} · ${session.width} × ${session.height} · ${session.levelCount} ${session.levelCount === 1 ? 'level' : 'levels'}`,
        )
      })
      .catch(reportViewerActionError)
  })
  async function loadPendingLocalFiles(files: File[]): Promise<void> {
    if (files.length === 0) {
      status('Choose at least one local file before loading', { error: true })
      return
    }
    const label =
      files.length === 1
        ? files[0]!.name
        : `${files[0]!.name} (+${files.length - 1} more)`
    if (
      shouldStackEmFiles(files) ||
      (files.length === 1 && isEmVolumeName(files[0]!.name))
    ) {
      await openEmVolumeFromSource(files, label)
      return
    }
    await openExternalSlideSource(files, label)
  }
  els.localImageFiles.addEventListener('change', () => {
    pendingLocalFiles = Array.from(els.localImageFiles.files ?? [])
    els.emStackOptions.hidden = !shouldStackEmFiles(pendingLocalFiles)
    if (pendingLocalFiles.length === 0) {
      cancelExampleForControlEdit()
      return
    }
    cancelExampleForSceneLoad({ replaceScene: true })
    if (els.source.value !== 'files') {
      els.source.value = 'files'
      syncSourceControls()
    }
    loadPendingLocalFiles(pendingLocalFiles).catch(reportViewerActionError)
  })
  els.autoContrast.addEventListener('click', applyAutoContrast)
  els.windowLevel.addEventListener('input', handleWindowInput)
  els.windowWidth.addEventListener('input', handleWindowInput)
  els.windowMin.addEventListener('input', () => {
    handleWindowRangeInput('min')
  })
  els.windowMax.addEventListener('input', () => {
    handleWindowRangeInput('max')
  })
  els.interactionTool.addEventListener('click', toggleInteractionTool)
  els.showScaleBar.addEventListener('change', syncScaleBarVisibility)
  els.clearMeasurements.addEventListener('click', clearMeasurements)
  els.showCrosshair.addEventListener('change', syncCrosshairVisibility)
  els.showStats.addEventListener('change', syncStatsVisibility)
  els.zarrUrl.addEventListener('input', () => {
    shouldInitializeCustomSource = true
    syncUrlRowControls()
    if (!activeExampleRollback) updateActiveCustomLayerFromControls()
    updateUrlFromControls()
  })
  els.customStainName.addEventListener('input', () => {
    if (!activeExampleRollback) updateActiveCustomLayerFromControls()
    updateUrlFromControls()
  })
  els.zarrUrl.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    loadCustomSourceFromInput()
  })
  els.addZarrUrl.addEventListener('click', () => {
    addCustomUrlInput().focus()
  })
  els.newCustomLayer.addEventListener('click', startNewCustomLayer)
  els.removeZarrUrl.addEventListener('click', () => {
    removeCustomUrlRow(els.zarrUrl.closest<HTMLElement>('.zarr-url-row')!, els.zarrUrl).catch(reportViewerActionError)
  })
  els.searchDandi.addEventListener('click', () => {
    searchDandiAssets().catch(reportViewerActionError)
  })
  for (const input of [els.dandisetId, els.dandiVersion, els.dandiQuery]) {
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      searchDandiAssets().catch(reportViewerActionError)
    })
  }
  els.clearDandiSelection.addEventListener('click', () => {
    clearSelectedDandiAssets().catch(reportViewerActionError)
  })
  async function loadNextbrainSubject(subjectId: string): Promise<void> {
    const resolvedLayers = nextbrainViewerLayers(subjectId)
    const desiredUrls = new Set(resolvedLayers.map((layer) => layer.storeUrl))
    // Always advance the epoch and abort any in-flight donor switch BEFORE
    // checking whether this subject is already loaded, so A -> B -> A rapid
    // clicks cancel B instead of letting B supersede the final A click.
    sceneEpoch += 1
    const dispatchEpoch = sceneEpoch
    sceneAbortController.abort('NextBrain hemisphere switched')
    sceneAbortController = new AbortController()
    const dispatchSceneSignal = sceneAbortController.signal
    activeExampleRollback = null

    await reloadQueue.run(async (queueSignal) => {
      if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) return
      const alreadyLoadedForSubject =
        stainLayers.length === resolvedLayers.length &&
        stainLayers.every(
          (layer) =>
            layer.source === 'nextbrain' &&
            layer.storeUrls.length === 1 &&
            desiredUrls.has(layer.storeUrls[0]!),
        )
      if (alreadyLoadedForSubject && activeStainLayerId) {
        committedNextbrainSubject = subjectId
        updateUrlFromControls()
        const targetLayer = activeStainLayer()
        if (!targetLayer) return
        await performReloadVolume(
          {
            reloadSource: true,
            dispatchEpoch,
            targetLayerId: targetLayer.id,
            targetStoreUrls: targetLayer.storeUrls,
            targetLayerName: targetLayer.name,
          },
          AbortSignal.any([queueSignal, dispatchSceneSignal]),
        )
        return
      }
      const replacingOtherLayers = stainLayers.some(
        (layer) => layer.source !== 'nextbrain',
      )
      stainLayerSceneMutationDepth++
      try {
        await waitForAdaptiveLodIdle()
        if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) return
        resetRenderCropForSourceChange()
        fixedZarrLevel = null
        requestedBaseLevel = null
        shouldInitializeCustomSource = true
        committedNextbrainSubject = subjectId
        await disposeChunkedVolume()
        if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) return
        stainLayerRuntimeLoads.clear()
        stainLayers = []
        activeStainLayerId = null
        nv?.clearAnnotations()
        els.measurementStatus.value = ''
        els.clearMeasurements.disabled = true
        for (const layer of resolvedLayers) {
          addLayer(layer.name, 'nextbrain', [layer.storeUrl])
        }
        updateUrlFromControls()
        const targetLayer = activeStainLayer()
        if (!targetLayer) return
        if (replacingOtherLayers) {
          technicalLog.log(
            `Replaced previous stain layers with NextBrain ${subjectId}`,
            'info',
          )
        }
        await performReloadVolume(
          {
            reloadSource: true,
            preserveView: false,
            dispatchEpoch,
            targetLayerId: targetLayer.id,
            targetStoreUrls: targetLayer.storeUrls,
            targetLayerName: targetLayer.name,
          },
          AbortSignal.any([queueSignal, dispatchSceneSignal]),
        )
      } finally {
        stainLayerSceneMutationDepth--
        flushDeferredAdaptiveLod()
      }
    })
  }

  els.reload.addEventListener('click', () => {
    if (els.source.value === 'files') {
      if (pendingLocalFiles.length > 0) {
        cancelExampleForSceneLoad({ replaceScene: true })
      } else {
        cancelExampleForControlEdit()
      }
      loadPendingLocalFiles(pendingLocalFiles).catch(reportViewerActionError)
      return
    }
    if (els.source.value === 'nextbrain') {
      cancelExampleForSceneLoad({ replaceScene: true })
      loadNextbrainSubject(els.nextbrainSubject.value).catch(
        reportViewerActionError,
      )
      return
    }
    if (els.source.value === 'custom') {
      const rawUrls = customStoreUrls()
      if (rawUrls.length === 1) {
        const kind = classifyRemoteUrl(rawUrls[0]!)
        if (kind === 'em-file') {
          cancelExampleForSceneLoad({ replaceScene: true })
          openEmVolumeFromSource(rawUrls[0]!, customStoreName(rawUrls[0]!)).catch(
            reportViewerActionError,
          )
          return
        }
        if (kind === 'slide') {
          cancelExampleForSceneLoad({ replaceScene: true })
          openExternalSlideSource(rawUrls[0]!, customStoreName(rawUrls[0]!)).catch(
            reportViewerActionError,
          )
          return
        }
      }
    }
    let customLayer: StainLayer | null = null
    if (els.source.value === 'custom') {
      if (customStoreUrls().length === 0) {
        cancelExampleForControlEdit()
        status('Add at least one OME-Zarr store URL before loading', { error: true })
        return
      }
      cancelExampleForSceneLoad({ replaceScene: false })
      try {
        customLayer = commitCustomLayer()
      } catch (error) {
        status(errorText(error), { error: true })
        return
      }
    } else {
      cancelExampleForSceneLoad({ replaceScene: activeStainLayerId === null })
    }
    const loading = customLayer && !stainLayerRuntimes.has(customLayer.id)
      ? loadSelectedStainLayerRuntime(customLayer.id)
      : reloadVolume({ reloadSource: true })
    loading.catch(reportViewerActionError)
  })
  els.downloadNifti.addEventListener('click', () => {
    downloadNifti().catch(reportViewerActionError)
  })
  els.niftiLevel.addEventListener('change', syncDownloadControl)
  els.createShareLink.addEventListener('click', () => {
    createShareLink().catch(reportViewerActionError)
  })

  window.addEventListener(
    'pagehide',
    () => {
      externalSlideController?.dispose()
      externalSlideController = null
    },
    { once: true },
  )

  const initialUrls = currentStoreUrls()
  if (
    els.source.value === 'custom' &&
    initialUrls.length === 1 &&
    classifyRemoteUrl(initialUrls[0]!) === 'em-file'
  ) {
    await openEmVolumeFromSource(initialUrls[0]!, customStoreName(initialUrls[0]!))
  } else if (
    els.source.value === 'custom' &&
    initialUrls.length === 1 &&
    classifyRemoteUrl(initialUrls[0]!) === 'slide'
  ) {
    await openExternalSlideSource(initialUrls[0]!, customStoreName(initialUrls[0]!))
  } else if (currentSourceKind() === 'omezarr' && initialUrls.length === 0) {
    // The page's own copy names DANDI, the default source.
    if (els.source.value !== 'dandi') showEmptyState(emptySourceMessage())
    syncDownloadControl()
    syncZarrLevelControl()
    syncBudgetPlanOptions(null)
    applyRenderModeToNv()
  } else {
    await reloadVolume({ reloadSource: true, view: initialSharedView })
  }
  if (initialSharedSettings && hasActiveViewerVolume()) {
    const sharedWindow = windowFromLevelWidth(
      initialSharedSettings.windowLevel,
      initialSharedSettings.windowWidth,
    )
    const preserveSharedWindow =
      !activeSource ||
      activeSource.kind === 'synthetic' ||
      !isGenericDtypeWindow(activeSource.dtype, sharedWindow)
    applySharedControlSettings(initialSharedSettings, preserveSharedWindow, false)
    syncScaleBarVisibility()
    syncCrosshairVisibility()
    if (preserveSharedWindow) {
      manualWindowRevision++
      autoWindowSession = null
      if (activeSource) {
        activeSource.defaultWindow = sharedWindow
        if (activeSource.kind !== 'synthetic') {
          const contrast = autoContrastStates.get(activeSource)
          if (contrast) contrast.automatic = false
        }
      }
      const volumeIndex = activeVolumeIndex()
      if (volumeIndex >= 0) {
        await nv.setVolume(volumeIndex, {
          calMin: sharedWindow.min,
          calMax: sharedWindow.max,
        })
      } else if (activeSource && nvSlideLayoutActive()) {
        commitAppliedWindow(activeSource, sharedWindow)
      }
    }
    if (nvSlideLayoutActive()) {
      await unmountNiivueVolumesForNvSlide()
      applyLayout()
    } else {
      applyLayout()
      await ensureNiivueVolumesForCurrentLayout()
      const focusMoved = syncFocusFromPan()
      scheduleAdaptiveLod(focusMoved)
    }
  }
  startHudPolling()
}

interface AutomationLayerClaim {
  token: symbol
  createdByAutomation: boolean
  originalAgentRoot: string | undefined
}
const automationLayerOwner = new Map<string, AutomationLayerClaim>()

async function openAutomationStore({ inputs, signal, progress }: OperationContext) {
  await initialized
  signal.throwIfAborted()
  const store = inputs.store
  if (Array.isArray(store)) throw new Error('An OME-Zarr store URL is required')
  cancelExampleForSceneLoad({ replaceScene: false })
  const dispatchEpoch = sceneEpoch
  const dispatchSceneSignal = sceneAbortController.signal
  const operationSignal = AbortSignal.any([signal, dispatchSceneSignal])
  resetRenderCropForSourceChange()
  activeStainLayerId = null
  fixedZarrLevel = null
  requestedBaseLevel = null
  shouldInitializeCustomSource = true
  els.source.value = 'custom'
  els.customStainName.value = 'Agent volume'
  setCustomStoreUrls([store.url])
  syncSourceControls()
  const existingLayerIds = new Set(stainLayers.map((entry) => entry.id))
  const layer = commitCustomLayer()
  const previousClaim = automationLayerOwner.get(layer.id)
  const createdByAutomation =
    !existingLayerIds.has(layer.id) ||
    Boolean(previousClaim?.createdByAutomation)
  const originalAgentRoot = previousClaim
    ? previousClaim.originalAgentRoot
    : agentLayerRoots.get(layer.id)
  const opToken = Symbol('automation-open')
  automationLayerOwner.set(layer.id, {
    token: opToken,
    createdByAutomation,
    originalAgentRoot,
  })
  agentLayerRoots.set(layer.id, normalizeZarrStoreUrl(store.url))
  progress({ message: 'Loading OME-Zarr metadata and image chunks' })
  let ownedRuntime: StainLayerRuntime | null = null
  try {
    const runtime = await loadSelectedStainLayerRuntime(layer.id, operationSignal, {
      onRuntimeCreated(created) {
        ownedRuntime = created
      },
    })
    if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) {
      throw new Error('The OME-Zarr volume load was superseded')
    }
    signal.throwIfAborted()
    if (!runtime) throw new Error('The OME-Zarr volume did not load')
    await waitForStainLayerUploads(operationSignal)
    signal.throwIfAborted()
    if (dispatchEpoch !== sceneEpoch || dispatchSceneSignal.aborted) {
      throw new Error('The OME-Zarr volume load was superseded')
    }
    if (stats.failures > 0) throw new Error('Some OME-Zarr image chunks failed to load')
    if (automationLayerOwner.get(layer.id)?.token === opToken) {
      automationLayerOwner.delete(layer.id)
    }
    return { artifacts: [], summary: {
      source: store.url,
      geometry: { dimensions: runtime.source.shape, spacing: runtime.source.spacing },
      dtype: runtime.source.dtype,
      kind: runtime.source.kind,
      view: captureView(),
    } }
  } catch (error) {
    const isLatestForLayer =
      automationLayerOwner.get(layer.id)?.token === opToken
    if (isLatestForLayer) {
      automationLayerOwner.delete(layer.id)
      if (originalAgentRoot !== undefined) {
        agentLayerRoots.set(layer.id, originalAgentRoot)
      } else {
        agentLayerRoots.delete(layer.id)
      }
    }
    const runtimeOwnedByThisOp =
      ownedRuntime !== null &&
      stainLayerRuntimes.get(layer.id) === ownedRuntime
    if (createdByAutomation && isLatestForLayer) {
      if (dispatchEpoch === sceneEpoch) {
        await removeStainLayer(layer.id)
      } else {
        await removeStainLayerRuntime(layer.id)
        stainLayers = stainLayers.filter((entry) => entry.id !== layer.id)
        if (activeStainLayerId === layer.id) activeStainLayerId = null
        renderStainLayers()
        syncDandiGroupActions()
        updateUrlFromControls()
      }
    } else {
      if (runtimeOwnedByThisOp) {
        await removeStainLayerRuntime(layer.id)
        if (dispatchEpoch === sceneEpoch && isLatestForLayer) {
          await applyCurrentStainLayerVisibility()
        }
      }
      if (dispatchEpoch !== sceneEpoch && isLatestForLayer) {
        if (activeStainLayerId === layer.id) activeStainLayerId = null
        renderStainLayers()
        syncDandiGroupActions()
        updateUrlFromControls()
      }
    }
    if (dispatchEpoch !== sceneEpoch && !signal.aborted) {
      throw new Error('The OME-Zarr volume load was superseded')
    }
    throw error
  }
}
const automation = registerAppAutomation({
  app: 'zarro',
  operations: { 'open-url': openAutomationStore, 'open-directory': openAutomationStore },
  sourceRoots: { store: normalizeZarrStoreUrl },
})
const initialized = main().finally(() => startupMetadata.dispose())
void initialized.catch((err: unknown) => { status(errorText(err), { error: true }) })
