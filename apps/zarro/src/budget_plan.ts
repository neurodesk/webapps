import {
  BUDGET_PLANS,
  slicesFloorLevel,
  VOLUME_RENDER_MODE,
  type BudgetPlan,
  type BudgetPlanName,
} from '@niivue/niivue'

export const BUDGET_PLAN_IDS = [
  'focus',
  'slices-256',
  'slices-384',
  'slices-512',
  'uniform',
  'interactive',
] as const

export type BudgetPlanPresetId = (typeof BUDGET_PLAN_IDS)[number]

export const DEFAULT_BUDGET_PLAN_ID: BudgetPlanPresetId = 'focus'

export const RENDER_MODE_IDS = [
  'volume',
  'mip',
  'slices',
  'cinematic-faster',
  'cinematic-better',
] as const

export type RenderModeId = (typeof RENDER_MODE_IDS)[number]

export const DEFAULT_RENDER_MODE_ID: RenderModeId = 'volume'

const MIB = 1024 * 1024

export const SLICES_FLOOR_PRESETS: Readonly<
  Record<
    'slices-256' | 'slices-384' | 'slices-512',
    { readonly floorMaxEdge: number; readonly budgetBytes: number }
  >
> = {
  'slices-256': { floorMaxEdge: 256, budgetBytes: 192 * MIB },
  'slices-384': { floorMaxEdge: 384, budgetBytes: 640 * MIB },
  'slices-512': { floorMaxEdge: 512, budgetBytes: 1536 * MIB },
}

export type SlicesBudgetPlanId = keyof typeof SLICES_FLOOR_PRESETS

export interface SlicesEligibility {
  eligible: boolean
  floorLevel: number | null
  reason: string
}

export interface EffectiveBudgetPlanResult {
  planId: BudgetPlanPresetId
  refusal: string
}

export interface CinematicRenderSupport {
  supported: boolean
  autoUpgradePlan: SlicesBudgetPlanId | null
  reason: string
}

export function isBudgetPlanPresetId(
  value: string | null | undefined,
): value is BudgetPlanPresetId {
  return (
    typeof value === 'string' &&
    (BUDGET_PLAN_IDS as readonly string[]).includes(value)
  )
}

export function isSlicesBudgetPlan(
  value: string | null | undefined,
): value is SlicesBudgetPlanId {
  return typeof value === 'string' && value in SLICES_FLOOR_PRESETS
}

export function isRenderModeId(
  value: string | null | undefined,
): value is RenderModeId {
  return (
    typeof value === 'string' &&
    (RENDER_MODE_IDS as readonly string[]).includes(value)
  )
}

export function isCinematicRenderMode(value: RenderModeId): boolean {
  return value === 'cinematic-faster' || value === 'cinematic-better'
}

export function budgetPlanSpec(
  planId: BudgetPlanPresetId,
  fallbackBudgetBytes: number,
): BudgetPlan {
  if (isSlicesBudgetPlan(planId)) {
    const preset = SLICES_FLOOR_PRESETS[planId]
    return {
      ...BUDGET_PLANS.slices,
      floorMaxEdge: preset.floorMaxEdge,
      budgetBytes: preset.budgetBytes,
    }
  }
  return {
    ...BUDGET_PLANS[planId as Exclude<BudgetPlanName, 'slices'>],
    budgetBytes: fallbackBudgetBytes,
  }
}

export function evaluateSlicesPlanEligibility(
  planId: SlicesBudgetPlanId,
  levelShapes: readonly (readonly number[])[],
): SlicesEligibility {
  if (levelShapes.length === 0) {
    return {
      eligible: false,
      floorLevel: null,
      reason: 'Load a multiscale volume to use a slices 3D floor plan.',
    }
  }
  const preset = SLICES_FLOOR_PRESETS[planId]
  const floorLevel = slicesFloorLevel(
    levelShapes,
    preset.floorMaxEdge,
    preset.budgetBytes,
  )
  if (floorLevel !== null) {
    return { eligible: true, floorLevel, reason: '' }
  }
  const coarsest = levelShapes[levelShapes.length - 1]
  const coarsestText = coarsest ? coarsest.join(' × ') : 'unknown'
  return {
    eligible: false,
    floorLevel: null,
    reason: `Needs a level ≤ ${preset.floorMaxEdge} voxels per axis; coarsest is ${coarsestText}.`,
  }
}

export function preferredSlicesPlanForShapes(
  levelShapes: readonly (readonly number[])[],
): SlicesBudgetPlanId | null {
  for (const candidate of [
    'slices-384',
    'slices-256',
    'slices-512',
  ] as const) {
    if (evaluateSlicesPlanEligibility(candidate, levelShapes).eligible) {
      return candidate
    }
  }
  return null
}

export function resolveEffectiveBudgetPlan(
  wantedPlanId: BudgetPlanPresetId,
  levelShapes: readonly (readonly number[])[],
): EffectiveBudgetPlanResult {
  if (!isSlicesBudgetPlan(wantedPlanId)) {
    return { planId: wantedPlanId, refusal: '' }
  }
  const check = evaluateSlicesPlanEligibility(wantedPlanId, levelShapes)
  if (check.eligible) {
    return { planId: wantedPlanId, refusal: '' }
  }
  return { planId: 'focus', refusal: check.reason }
}

export function cinematicRenderSupport(options: {
  isScalar: boolean
  isWholeVolume: boolean
  effectivePlanId: BudgetPlanPresetId
  levelShapes: readonly (readonly number[])[]
}): CinematicRenderSupport {
  if (!options.isScalar) {
    return {
      supported: false,
      autoUpgradePlan: null,
      reason: 'Cinematic rendering requires a scalar volume (not RGB or label).',
    }
  }
  if (options.isWholeVolume || isSlicesBudgetPlan(options.effectivePlanId)) {
    return { supported: true, autoUpgradePlan: null, reason: '' }
  }
  const upgrade = preferredSlicesPlanForShapes(options.levelShapes)
  if (upgrade) {
    return { supported: true, autoUpgradePlan: upgrade, reason: '' }
  }
  return {
    supported: false,
    autoUpgradePlan: null,
    reason:
      'Cinematic tiled rendering needs a slices budget plan with a pyramid floor ≤ 512 voxels per axis.',
  }
}

export function volumeRenderModeFor(mode: RenderModeId): number {
  switch (mode) {
    case 'mip':
      return VOLUME_RENDER_MODE.MAXIMUM
    case 'slices':
      return VOLUME_RENDER_MODE.SLICES
    case 'cinematic-faster':
    case 'cinematic-better':
      return VOLUME_RENDER_MODE.CINEMATIC
    case 'volume':
    default:
      return VOLUME_RENDER_MODE.COMPOSITE
  }
}

export function isDeferredCinematicLighting(mode: RenderModeId): boolean {
  return mode === 'cinematic-faster'
}
