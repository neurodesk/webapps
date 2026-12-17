import assert from 'node:assert/strict'
import test from 'node:test'
import { VOLUME_RENDER_MODE } from '@niivue/niivue'
import {
  budgetPlanSpec,
  cinematicRenderSupport,
  evaluateSlicesPlanEligibility,
  isDeferredCinematicLighting,
  preferredSlicesPlanForShapes,
  resolveEffectiveBudgetPlan,
  volumeRenderModeFor,
} from '../src/budget_plan.ts'

test('budgetPlanSpec builds slices floor plans with dedicated GPU budgets and passes fallback budget to octree plans', () => {
  const slices384 = budgetPlanSpec('slices-384', 8 * 1024 * 1024 * 1024)
  assert.equal(slices384.placement, 'slices')
  assert.equal(slices384.floorMaxEdge, 384)
  assert.equal(slices384.budgetBytes, 640 * 1024 * 1024)

  const focus = budgetPlanSpec('focus', 2 * 1024 * 1024 * 1024)
  assert.equal(focus.budgetBytes, 2 * 1024 * 1024 * 1024)
  assert.equal(focus.focus, 'crosshair')

  const uniform = budgetPlanSpec('uniform', 4 * 1024 * 1024 * 1024)
  assert.equal(uniform.radius, 'volume')
  assert.equal(uniform.budgetBytes, 4 * 1024 * 1024 * 1024)
})

test('evaluateSlicesPlanEligibility selects the finest pyramid floor within the edge cap and rejects oversized pyramids', () => {
  const pyramid = [
    [2048, 2048, 512],
    [1024, 1024, 256],
    [512, 512, 128],
    [256, 256, 64],
  ]
  const s256 = evaluateSlicesPlanEligibility('slices-256', pyramid)
  assert.equal(s256.eligible, true)
  assert.equal(s256.floorLevel, 3)

  const s512 = evaluateSlicesPlanEligibility('slices-512', pyramid)
  assert.equal(s512.eligible, true)
  assert.equal(s512.floorLevel, 2)

  const huge = [[2048, 2048, 1024], [1024, 1024, 512]]
  const rejected = evaluateSlicesPlanEligibility('slices-384', huge)
  assert.equal(rejected.eligible, false)
  assert.equal(rejected.floorLevel, null)
  assert.match(rejected.reason, /384/)

  const fallback = resolveEffectiveBudgetPlan('slices-384', huge)
  assert.equal(fallback.planId, 'focus')
  assert.ok(fallback.refusal.length > 0)
})

test('cinematicRenderSupport enables scalar whole or slices volumes and proposes a slices upgrade for eligible octree pyramids', () => {
  const pyramid = [
    [1024, 1024, 512],
    [512, 512, 256],
    [256, 256, 128],
  ]
  const autoUpgrade = cinematicRenderSupport({
    isScalar: true,
    isWholeVolume: false,
    effectivePlanId: 'focus',
    levelShapes: pyramid,
  })
  assert.equal(autoUpgrade.supported, true)
  assert.equal(autoUpgrade.autoUpgradePlan, 'slices-384')

  const rgbDenied = cinematicRenderSupport({
    isScalar: false,
    isWholeVolume: true,
    effectivePlanId: 'slices-384',
    levelShapes: pyramid,
  })
  assert.equal(rgbDenied.supported, false)
  assert.match(rgbDenied.reason, /scalar/i)

  const oversized = [[1024, 1024, 1024]]
  assert.equal(preferredSlicesPlanForShapes(oversized), null)
  const oversizedDenied = cinematicRenderSupport({
    isScalar: true,
    isWholeVolume: false,
    effectivePlanId: 'focus',
    levelShapes: oversized,
  })
  assert.equal(oversizedDenied.supported, false)
  assert.equal(oversizedDenied.autoUpgradePlan, null)
})

test('volumeRenderModeFor and isDeferredCinematicLighting map render modes onto NiiVue constants', () => {
  assert.equal(volumeRenderModeFor('volume'), VOLUME_RENDER_MODE.COMPOSITE)
  assert.equal(volumeRenderModeFor('mip'), VOLUME_RENDER_MODE.MAXIMUM)
  assert.equal(volumeRenderModeFor('slices'), VOLUME_RENDER_MODE.SLICES)
  assert.equal(volumeRenderModeFor('cinematic-faster'), VOLUME_RENDER_MODE.CINEMATIC)
  assert.equal(volumeRenderModeFor('cinematic-better'), VOLUME_RENDER_MODE.CINEMATIC)
  assert.equal(isDeferredCinematicLighting('cinematic-faster'), true)
  assert.equal(isDeferredCinematicLighting('cinematic-better'), false)
})
