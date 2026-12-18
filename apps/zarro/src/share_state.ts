import { isLayoutId } from './viewer_layout.ts'
import {
  isBudgetPlanPresetId,
  isRenderModeId,
  type BudgetPlanPresetId,
  type RenderModeId,
} from './budget_plan.ts'
import {
  parseNvSlideShareSnapshot,
  stringifyNvSlideShareSnapshot,
  type NvSlideShareSnapshotV1,
} from './nvslide_share_state.ts'

export interface ShareableViewState {
  layout: number
  azimuth: number
  elevation: number
  scale: number
  crosshair: [number, number, number]
  pan2D: [number, number, number, number]
  renderPan: [number, number]
  colormap: string
  windowLevel: number
  windowWidth: number
  scrollZoomSpeed: number
  detailBudgetGiB: number
  showCrosshair: boolean
  showScaleBar: boolean
  showStats: boolean
  nvSlideNavigation: NvSlideShareSnapshotV1 | null
  budgetPlan?: BudgetPlanPresetId
  renderMode?: RenderModeId
}

function finiteNumber(value: string | null): number | null {
  if (value === null || value.trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function numberList(value: string | null, length: number): number[] | null {
  if (!value) return null
  const values = value.split(',').map((item) => Number(item))
  return values.length === length && values.every(Number.isFinite) ? values : null
}

function compactNumber(value: number): string {
  return String(Number(value.toFixed(6)))
}

export function writeShareState(url: URL, state: ShareableViewState): URL {
  url.searchParams.set('layout', String(state.layout))
  url.searchParams.set('zoom', compactNumber(state.pan2D[3]))
  url.searchParams.set('pan', state.pan2D.slice(0, 3).map(compactNumber).join(','))
  url.searchParams.set('crosshair', state.crosshair.map(compactNumber).join(','))
  url.searchParams.set('azimuth', compactNumber(state.azimuth))
  url.searchParams.set('elevation', compactNumber(state.elevation))
  url.searchParams.set('scale', compactNumber(state.scale))
  url.searchParams.set('renderPan', state.renderPan.map(compactNumber).join(','))
  url.searchParams.set('colormap', state.colormap)
  url.searchParams.set('wl', compactNumber(state.windowLevel))
  url.searchParams.set('ww', compactNumber(state.windowWidth))
  url.searchParams.set('scrollZoomSpeed', compactNumber(state.scrollZoomSpeed))
  url.searchParams.set('detailBudget', compactNumber(state.detailBudgetGiB))
  url.searchParams.delete('equalViews')
  url.searchParams.set('crosshairVisible', state.showCrosshair ? '1' : '0')
  url.searchParams.set('scaleBar', state.showScaleBar ? '1' : '0')
  url.searchParams.set('stats', state.showStats ? '1' : '0')
  if (state.nvSlideNavigation) {
    url.searchParams.set(
      'nvslide',
      stringifyNvSlideShareSnapshot(state.nvSlideNavigation),
    )
  } else {
    url.searchParams.delete('nvslide')
  }
  if (state.budgetPlan) {
    url.searchParams.set('plan', state.budgetPlan)
  } else {
    url.searchParams.delete('plan')
  }
  if (state.renderMode) {
    url.searchParams.set('render', state.renderMode)
  } else {
    url.searchParams.delete('render')
  }
  return url
}

export function readShareState(
  params: URLSearchParams,
  defaults: ShareableViewState,
): ShareableViewState {
  const layout = finiteNumber(params.get('layout'))
  const zoom = finiteNumber(params.get('zoom'))
  const pan = numberList(params.get('pan'), 3)
  const crosshair = numberList(params.get('crosshair'), 3)
  const renderPan = numberList(params.get('renderPan'), 2)
  const scrollZoomSpeed = finiteNumber(params.get('scrollZoomSpeed'))
  const detailBudgetGiB = finiteNumber(params.get('detailBudget'))
  const planParam = params.get('plan')
  const renderParam = params.get('render')
  const resolvedBudgetPlan = isBudgetPlanPresetId(planParam)
    ? planParam
    : defaults.budgetPlan
  const resolvedRenderMode = isRenderModeId(renderParam)
    ? renderParam
    : renderParam === 'cinematic'
      ? 'cinematic-better'
      : defaults.renderMode
  const legacyEqualViews = params.get('equalViews')
  const resolvedLayout =
    layout === 3 || (layout === null && legacyEqualViews !== null)
      ? legacyEqualViews === '0'
        ? 30
        : 31
      : layout !== null && isLayoutId(layout)
        ? layout
        : defaults.layout
  const result: ShareableViewState = {
    ...defaults,
    layout: resolvedLayout,
    azimuth: finiteNumber(params.get('azimuth')) ?? defaults.azimuth,
    elevation: finiteNumber(params.get('elevation')) ?? defaults.elevation,
    scale: finiteNumber(params.get('scale')) ?? defaults.scale,
    crosshair: (crosshair ?? defaults.crosshair) as [number, number, number],
    pan2D: [
      pan?.[0] ?? defaults.pan2D[0],
      pan?.[1] ?? defaults.pan2D[1],
      pan?.[2] ?? defaults.pan2D[2],
      zoom !== null && zoom > 0 ? zoom : defaults.pan2D[3],
    ],
    renderPan: (renderPan ?? defaults.renderPan) as [number, number],
    colormap: params.get('colormap') || defaults.colormap,
    windowLevel: finiteNumber(params.get('wl')) ?? defaults.windowLevel,
    windowWidth: finiteNumber(params.get('ww')) ?? defaults.windowWidth,
    scrollZoomSpeed:
      scrollZoomSpeed !== null &&
      scrollZoomSpeed >= 0.25 &&
      scrollZoomSpeed <= 10
        ? scrollZoomSpeed
        : defaults.scrollZoomSpeed,
    detailBudgetGiB:
      detailBudgetGiB !== null &&
      detailBudgetGiB >= 0.5 &&
      detailBudgetGiB <= 8
        ? detailBudgetGiB
        : defaults.detailBudgetGiB,
    showCrosshair:
      params.get('crosshairVisible') === null
        ? defaults.showCrosshair
        : params.get('crosshairVisible') !== '0',
    showScaleBar:
      params.get('scaleBar') === null
        ? defaults.showScaleBar
        : params.get('scaleBar') !== '0',
    showStats:
      params.get('stats') === null ? defaults.showStats : params.get('stats') !== '0',
    nvSlideNavigation: parseNvSlideShareSnapshot(params.get('nvslide')),
  }
  if (resolvedBudgetPlan !== undefined) result.budgetPlan = resolvedBudgetPlan
  if (resolvedRenderMode !== undefined) result.renderMode = resolvedRenderMode
  return result
}
