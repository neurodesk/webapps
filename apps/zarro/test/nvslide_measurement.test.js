import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatMeasuredDistance,
  measurementFromSlidePoints,
  measurementIndexAtSlidePoint,
  measurementSegmentOnPlane,
  pickMeasurementAnnotationOnTiles,
  slidePointToMeasurementMM,
} from '../src/nvslide_measurement.ts'

const axial = {
  plane: 'axial',
  shape: [100, 80, 20],
  spacing: [0.01, 0.02, 0.5],
  normalIndex: 7,
  manifestWidth: 100,
  manifestHeight: 160,
}

test('maps NVSlide points into world millimetres', () => {
  assert.deepEqual(
    slidePointToMeasurementMM({ x: 25, y: 40 }, axial),
    [0.25, 0.4, 3.5],
  )
  const measurement = measurementFromSlidePoints(
    { x: 25, y: 40 },
    { x: 75, y: 120 },
    axial,
  )
  assert.deepEqual(measurement.startMM, [0.25, 0.4, 3.5])
  assert.deepEqual(measurement.endMM, [0.75, 1.2, 3.5])
  assert.ok(Math.abs(measurement.distance - Math.hypot(0.5, 0.8)) < 1e-12)
})

test('projects only measurements on the displayed plane', () => {
  const visible = {
    startMM: [0.2, 0.4, 3.5],
    endMM: [0.8, 1.2, 3.5],
    distance: 1,
  }
  const hidden = {
    ...visible,
    startMM: [0.2, 0.4, 4],
    endMM: [0.8, 1.2, 4],
  }

  const segment = measurementSegmentOnPlane(visible, axial)
  assert.ok(segment)
  assert.ok(Math.abs(segment.start.x - 20) < 1e-12)
  assert.ok(Math.abs(segment.start.y - 40) < 1e-12)
  assert.ok(Math.abs(segment.end.x - 80) < 1e-12)
  assert.ok(Math.abs(segment.end.y - 120) < 1e-12)
  assert.equal(measurementSegmentOnPlane(hidden, axial), null)
})

test('finds the nearest visible NVSlide measurement', () => {
  const measurements = [
    {
      startMM: [0.2, 0.4, 3.5],
      endMM: [0.8, 1.2, 3.5],
      distance: 1,
    },
    {
      startMM: [0.1, 0.1, 4],
      endMM: [0.9, 0.1, 4],
      distance: 0.8,
    },
  ]

  assert.equal(
    measurementIndexAtSlidePoint(measurements, axial, { x: 50, y: 82 }, 5),
    0,
  )
  assert.equal(
    measurementIndexAtSlidePoint(measurements, axial, { x: 50, y: 100 }, 5),
    -1,
  )
})

test('formats nanometre, micrometre, and millimetre distances', () => {
  assert.equal(formatMeasuredDistance(0.00025), '250 nm')
  assert.equal(formatMeasuredDistance(0.025), '25 µm')
  assert.equal(formatMeasuredDistance(2.345), '2.35 mm')
})

test('projects unrendered measureLine annotations onto 2D slice tiles', () => {
  // Identity orthographic MVP maps world [-1, 1] x [-1, 1] directly to NDC.
  // With ltwh [0, 0, 200, 200], world (0, 0) -> canvas (100, 100) and
  // world (0.5, 0.5) -> canvas (150, 50).
  const identityMvp = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]
  const axialTile = {
    axCorSag: 0,
    leftTopWidthHeight: [0, 0, 200, 200],
    mvpMatrix: identityMvp,
    planeNormal: [0, 0, 1],
    planePoint: [0, 0, 0.005],
  }
  const renderTile = {
    axCorSag: 4,
    leftTopWidthHeight: [0, 0, 200, 200],
    mvpMatrix: identityMvp,
    planeNormal: [0, 0, 1],
    planePoint: [0, 0, 0.005],
  }
  const spacing = [0.001, 0.001, 0.001]
  const annotations = [
    {
      id: 'other-slice',
      sliceType: 0,
      slicePosition: 0.007,
      anchorMM: [0, 0, 0.007],
      shape: {
        type: 'measureLine',
        start: { x: 0, y: 0 },
        end: { x: 0.5, y: 0.5 },
      },
    },
    {
      id: 'same-slice',
      sliceType: 0,
      slicePosition: 0.005,
      anchorMM: [0, 0, 0.005],
      shape: {
        type: 'measureLine',
        start: { x: 0, y: 0 },
        end: { x: 0.5, y: 0.5 },
      },
    },
    {
      id: 'non-measure',
      sliceType: 0,
      slicePosition: 0.005,
      anchorMM: [0, 0, 0.005],
      shape: {
        type: 'line',
        start: { x: 0, y: 0 },
        end: { x: 0.5, y: 0.5 },
      },
    },
  ]

  // Midpoint of (100, 100) -> (150, 50) is (125, 75).
  const hit = pickMeasurementAnnotationOnTiles(
    { x: 125, y: 75 },
    annotations,
    [renderTile, axialTile],
    12,
    spacing,
  )
  assert.ok(hit)
  assert.equal(hit.index, 1)
  assert.ok(hit.distance < 1e-9)

  // Point 10 px off the midpoint still hits within 12 px tolerance.
  const nearHit = pickMeasurementAnnotationOnTiles(
    { x: 125, y: 85 },
    annotations,
    [axialTile],
    12,
    spacing,
  )
  assert.ok(nearHit)
  assert.equal(nearHit.index, 1)

  // Point far from the segment misses.
  assert.equal(
    pickMeasurementAnnotationOnTiles(
      { x: 20, y: 20 },
      annotations,
      [axialTile],
      12,
      spacing,
    ),
    null,
  )

  // Click outside the tile rect misses even if within hitRadiusPx of a projected line.
  assert.equal(
    pickMeasurementAnnotationOnTiles(
      { x: 205, y: 75 },
      annotations,
      [axialTile],
      12,
      spacing,
    ),
    null,
  )
})

test('picks the nearest unrendered measureLine on coronal and sagittal tiles', () => {
  // Coronal tile maps world X -> NDC X, world Z -> NDC Y (Y is normal).
  const coronalMvp = [
    1, 0, 0, 0,
    0, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
  ]
  const coronalTile = {
    axCorSag: 1,
    leftTopWidthHeight: [200, 0, 200, 200],
    mvpMatrix: coronalMvp,
    planeNormal: [0, 1, 0],
    planePoint: [0, 2, 0],
  }
  const annotations = [
    {
      id: 'farther',
      sliceType: 1,
      slicePosition: 2,
      shape: {
        type: 'measureLine',
        start: { x: -0.5, y: 0.2 },
        end: { x: 0.5, y: 0.2 },
      },
    },
    {
      id: 'closer',
      sliceType: 1,
      slicePosition: 2,
      shape: {
        type: 'measureLine',
        start: { x: -0.5, y: 0 },
        end: { x: 0.5, y: 0 },
      },
    },
  ]

  // On coronalTile [200, 0, 200, 200]:
  // 'closer' projects to y = 100, 'farther' projects to y = 80.
  const hit = pickMeasurementAnnotationOnTiles(
    { x: 300, y: 97 },
    annotations,
    [coronalTile],
    12,
    [1, 1, 1],
  )
  assert.ok(hit)
  assert.equal(hit.index, 1)
  assert.ok(Math.abs(hit.distance - 3) < 1e-9)
})

test('matches NiiVue oblique plane tolerance and ignores zero-length lines', () => {
  // Oblique axial tile with normal (0.6, 0, 0.8) and 1 mm voxels:
  // dominant axis is Z (|n_z| = 0.8), so tolerance is 0.5 / 0.8 = 0.625 mm.
  // An MVP that mixes Z into screen Y verifies slice2DToPlaneMM solves Z on the plane.
  const obliqueMvp = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0.5, 0, 0,
    0, 0, 0, 1,
  ]
  const obliqueTile = {
    axCorSag: 0,
    leftTopWidthHeight: [0, 0, 200, 200],
    mvpMatrix: obliqueMvp,
    planeNormal: [0.6, 0, 0.8],
    planePoint: [0, 0, 0],
  }
  const zeroLength = {
    id: 'zero',
    sliceType: 0,
    slicePosition: 0,
    anchorMM: [0, 0, 0],
    shape: {
      type: 'measureLine',
      start: { x: 0, y: 0 },
      end: { x: 0, y: 0 },
    },
  }
  const atLimit = {
    id: 'at-limit',
    sliceType: 0,
    slicePosition: 0,
    // Perpendicular distance along (0.6, 0, 0.8) is 0.625 mm (exact tolerance limit).
    anchorMM: [0.375, 0, 0.5],
    shape: {
      type: 'measureLine',
      start: { x: 0, y: 0 },
      end: { x: 0.8, y: 0 },
    },
  }
  const beyondLimit = {
    id: 'beyond-limit',
    sliceType: 0,
    slicePosition: 0,
    // Perpendicular distance is 0.65 mm (> 0.625 mm).
    anchorMM: [0.39, 0, 0.52],
    shape: {
      type: 'measureLine',
      start: { x: 0, y: 0 },
      end: { x: 0.8, y: 0 },
    },
  }

  // For end (x=0.8, y=0) on plane 0.6*x + 0.8*z = 0, z = -0.6.
  // Under obliqueMvp, ndcX = 0.8 -> canvasX = 180;
  // ndcY = y + 0.5*z = -0.3 -> canvasY = (1 - (-0.3)) * 100 = 130.
  // Start (0, 0) -> (100, 100), so midpoint is (140, 115).
  assert.equal(
    pickMeasurementAnnotationOnTiles(
      { x: 100, y: 100 },
      [zeroLength],
      [obliqueTile],
      12,
      [1, 1, 1],
    ),
    null,
  )
  const hitAtLimit = pickMeasurementAnnotationOnTiles(
    { x: 140, y: 115 },
    [beyondLimit, atLimit],
    [obliqueTile],
    6,
    [1, 1, 1],
  )
  assert.ok(hitAtLimit)
  assert.equal(hitAtLimit.index, 1)
  assert.ok(hitAtLimit.distance < 1e-9)
})
