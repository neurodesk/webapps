import {
  createSlideView,
  DRAG_MODE,
  NVSlide,
  slideStatsSummary,
  type SlideTileSource,
  type SlideView,
} from '@niivue/niivue'
import type {
  OpenedSlides,
  SlideCandidate,
  SlideKind,
} from '@niivue/nv-ext-tile/open'
import type { Backend } from './backend.ts'

export interface ExternalSlideSession {
  readonly kind: SlideKind
  readonly candidates: readonly SlideCandidate[]
  readonly skipped: readonly { label: string; reason: string }[]
  readonly activeIndex: number
  readonly activeLabel: string
  readonly width: number
  readonly height: number
  readonly levelCount: number
}

export interface ExternalSlideController {
  open(
    input: string | File[],
    options?: {
      signal?: AbortSignal
      onProgress?: (done: number, total: number) => void
    },
  ): Promise<ExternalSlideSession>
  selectCandidate(
    index: number,
    signal?: AbortSignal,
  ): Promise<ExternalSlideSession>
  setScaleBarVisible(visible: boolean): void
  statsRows(): Array<[string, string]>
  session(): ExternalSlideSession | null
  clear(): void
  dispose(): void
}

const SLIDE_KIND_LABELS: Record<SlideKind, string> = {
  tiff: 'OpenSlide / TIFF',
  dicom: 'DICOM-WSI',
  'dicom-tiff': 'DICOM-TIFF',
  zarr: 'OME-Zarr slide',
  dzi: 'Deep Zoom',
  iiif: 'IIIF Image',
  'iiif-manifest': 'IIIF Presentation',
  manifest: 'DICOM-WSI manifest',
  dicomweb: 'DICOMweb WSI',
  precomputed: 'Neuroglancer Precomputed',
  fits: 'FITS astronomy',
}

export function slideKindLabel(kind: SlideKind): string {
  return SLIDE_KIND_LABELS[kind] ?? kind
}

export function createExternalSlideController(
  canvas: HTMLCanvasElement,
  options: {
    backend: Backend
    scaleBarVisible: boolean
    onRender?: () => void
  },
): ExternalSlideController {
  let view: SlideView | null = null
  let opened: OpenedSlides | null = null
  let activeSource: SlideTileSource | null = null
  let activeSession: ExternalSlideSession | null = null
  let scaleBarVisible = options.scaleBarVisible

  async function ensureView(): Promise<SlideView> {
    if (view) return view
    view = await createSlideView(canvas, {
      backend: options.backend,
      overlayStyle: { isRulerVisible: scaleBarVisible },
      controller: {
        secondaryDragMode: DRAG_MODE.roiSelection,
      },
      onRender: () => {
        options.onRender?.()
      },
    })
    view.renderer.clearColor = [0.02, 0.03, 0.03]
    return view
  }

  function releaseActiveSource(): void {
    view?.setSlide(null)
    activeSource?.dispose?.()
    activeSource = null
    activeSession = null
  }

  async function showCandidate(
    slides: OpenedSlides,
    index: number,
    signal?: AbortSignal,
  ): Promise<ExternalSlideSession> {
    const candidate = slides.candidates[index]
    if (!candidate) {
      throw new Error(`Slide ${index + 1} is unavailable`)
    }
    if (candidate.list) {
      const children = await candidate.list(signal)
      if (children.length === 0) {
        throw new Error(`Collection "${candidate.label}" contains no readable slides`)
      }
      const nextOpened: OpenedSlides = {
        kind: slides.kind,
        candidates: children,
        skipped: slides.skipped,
      }
      opened = nextOpened
      return showCandidate(nextOpened, 0, signal)
    }
    const source = await candidate.open(signal)
    if (signal?.aborted) {
      source.dispose?.()
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    }
    const slideView = await ensureView()
    releaseActiveSource()
    const slide = NVSlide.fromSource(source)
    activeSource = source
    slideView.setSlide(slide, { fit: true })
    slideView.overlayStyle = { isRulerVisible: scaleBarVisible }
    slideView.requestRender()
    activeSession = {
      kind: slides.kind,
      candidates: slides.candidates,
      skipped: slides.skipped ?? [],
      activeIndex: index,
      activeLabel: candidate.label,
      width: slide.manifest.width,
      height: slide.manifest.height,
      levelCount: slide.manifest.levels.length,
    }
    return activeSession
  }

  return {
    async open(input, openOptions = {}) {
      const { openSlide } = await import('@niivue/nv-ext-tile/open')
      const result = await openSlide(input, {
        signal: openOptions.signal,
        onProgress: openOptions.onProgress,
      })
      if (result.candidates.length === 0) {
        const skippedReason = result.skipped?.[0]?.reason
        throw new Error(
          skippedReason || 'No supported slide or image was found in the source',
        )
      }
      opened = result
      return showCandidate(result, 0, openOptions.signal)
    },
    async selectCandidate(index, signal) {
      if (!opened) throw new Error('No external slide collection is open')
      return showCandidate(opened, index, signal)
    },
    setScaleBarVisible(visible) {
      scaleBarVisible = visible
      if (view) {
        view.overlayStyle = { isRulerVisible: visible }
        view.requestRender()
      }
    },
    statsRows() {
      if (!view?.slide) return []
      return slideStatsSummary(view.slide, view.screen())
    },
    session() {
      return activeSession
    },
    clear() {
      releaseActiveSource()
      opened = null
    },
    dispose() {
      releaseActiveSource()
      opened = null
      view?.destroy()
      view = null
    },
  }
}
