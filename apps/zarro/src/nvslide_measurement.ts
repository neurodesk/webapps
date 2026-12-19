import {
  PLANE_DEFINITIONS,
  type Shape3,
  type VolumePlane,
} from './volume_plane_source.ts'

export interface NvSlidePoint {
  x: number
  y: number
}

export interface NvSlideMeasurement {
  startMM: readonly [number, number, number]
  endMM: readonly [number, number, number]
  distance: number
}

export interface NvSlideMeasurementGeometry {
  plane: VolumePlane
  shape: Shape3
  spacing: Shape3
  normalIndex: number
  manifestWidth: number
  manifestHeight: number
}

export interface NvSlideMeasurementSegment {
  start: NvSlidePoint
  end: NvSlidePoint
}

export interface SliceTileProjection {
  axCorSag: number
  leftTopWidthHeight?: ArrayLike<number>
  mvpMatrix?: ArrayLike<number>
  planeNormal?: ArrayLike<number>
  planePoint?: ArrayLike<number>
}

export interface SliceMeasureAnnotation {
  id: string
  sliceType: number
  slicePosition: number
  anchorMM?: readonly [number, number, number]
  shape?: {
    type: string
    start: NvSlidePoint
    end: NvSlidePoint
  }
}

export interface MeasurementAnnotationPick {
  index: number
  distance: number
}

const SLICE_WORLD_AXES = [
  [0, 1, 2], // axial: X/Y in-plane, Z normal
  [0, 2, 1], // coronal: X/Z in-plane, Y normal
  [1, 2, 0], // sagittal: Y/Z in-plane, X normal
] as const

const clampedFraction = (coordinate: number, extent: number): number => {
  if (!Number.isFinite(coordinate) || !Number.isFinite(extent) || extent <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, coordinate / extent))
}

const mmToSlide = (
  coordinateMM: number,
  voxelCount: number,
  spacing: number,
  manifestExtent: number,
): number => {
  const physicalExtent = voxelCount * spacing
  if (
    !Number.isFinite(coordinateMM) ||
    !Number.isFinite(physicalExtent) ||
    physicalExtent <= 0
  ) {
    return 0
  }
  return (coordinateMM / physicalExtent) * manifestExtent
}

const distanceToSegment = (
  point: NvSlidePoint,
  segment: NvSlideMeasurementSegment,
): number => {
  const dx = segment.end.x - segment.start.x
  const dy = segment.end.y - segment.start.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) {
    return Math.hypot(point.x - segment.start.x, point.y - segment.start.y)
  }
  const projection = Math.min(
    1,
    Math.max(
      0,
      ((point.x - segment.start.x) * dx +
        (point.y - segment.start.y) * dy) /
        lengthSquared,
    ),
  )
  return Math.hypot(
    point.x - (segment.start.x + projection * dx),
    point.y - (segment.start.y + projection * dy),
  )
}

export function slidePointToMeasurementMM(
  point: NvSlidePoint,
  geometry: NvSlideMeasurementGeometry,
): Shape3 {
  const definition = PLANE_DEFINITIONS[geometry.plane]
  const pointMM: Shape3 = [0, 0, 0]
  const uFraction = clampedFraction(point.x, geometry.manifestWidth)
  const vFraction = clampedFraction(point.y, geometry.manifestHeight)
  pointMM[definition.uAxis] =
    uFraction * geometry.shape[definition.uAxis] * geometry.spacing[definition.uAxis]
  pointMM[definition.vAxis] =
    vFraction * geometry.shape[definition.vAxis] * geometry.spacing[definition.vAxis]
  pointMM[definition.normalAxis] =
    geometry.normalIndex * geometry.spacing[definition.normalAxis]
  return pointMM
}

export function measurementFromSlidePoints(
  start: NvSlidePoint,
  end: NvSlidePoint,
  geometry: NvSlideMeasurementGeometry,
): NvSlideMeasurement {
  const startMM = slidePointToMeasurementMM(start, geometry)
  const endMM = slidePointToMeasurementMM(end, geometry)
  return {
    startMM,
    endMM,
    distance: Math.hypot(
      endMM[0] - startMM[0],
      endMM[1] - startMM[1],
      endMM[2] - startMM[2],
    ),
  }
}

export function measurementSegmentOnPlane(
  measurement: NvSlideMeasurement,
  geometry: NvSlideMeasurementGeometry,
): NvSlideMeasurementSegment | null {
  const definition = PLANE_DEFINITIONS[geometry.plane]
  const normalAxis = definition.normalAxis
  const planeMM = geometry.normalIndex * geometry.spacing[normalAxis]
  const tolerance = geometry.spacing[normalAxis] * 0.5 + Number.EPSILON
  if (
    Math.abs(measurement.startMM[normalAxis] - planeMM) > tolerance ||
    Math.abs(measurement.endMM[normalAxis] - planeMM) > tolerance
  ) {
    return null
  }
  return {
    start: {
      x: mmToSlide(
        measurement.startMM[definition.uAxis],
        geometry.shape[definition.uAxis],
        geometry.spacing[definition.uAxis],
        geometry.manifestWidth,
      ),
      y: mmToSlide(
        measurement.startMM[definition.vAxis],
        geometry.shape[definition.vAxis],
        geometry.spacing[definition.vAxis],
        geometry.manifestHeight,
      ),
    },
    end: {
      x: mmToSlide(
        measurement.endMM[definition.uAxis],
        geometry.shape[definition.uAxis],
        geometry.spacing[definition.uAxis],
        geometry.manifestWidth,
      ),
      y: mmToSlide(
        measurement.endMM[definition.vAxis],
        geometry.shape[definition.vAxis],
        geometry.spacing[definition.vAxis],
        geometry.manifestHeight,
      ),
    },
  }
}

export function measurementIndexAtSlidePoint(
  measurements: readonly NvSlideMeasurement[],
  geometry: NvSlideMeasurementGeometry,
  point: NvSlidePoint,
  hitRadius: number,
): number {
  let closestIndex = -1
  let closestDistance = hitRadius
  for (const [index, measurement] of measurements.entries()) {
    const segment = measurementSegmentOnPlane(measurement, geometry)
    if (!segment) continue
    const distance = distanceToSegment(point, segment)
    if (distance <= closestDistance) {
      closestDistance = distance
      closestIndex = index
    }
  }
  return closestIndex
}

export function formatMeasuredDistance(distanceMM: number): string {
  if (distanceMM < 0.001) {
    const nanometres = distanceMM * 1_000_000
    return `${nanometres.toFixed(nanometres < 10 ? 1 : 0)} nm`
  }
  if (distanceMM < 1) {
    const micrometres = distanceMM * 1000
    return `${micrometres.toFixed(micrometres < 10 ? 1 : 0)} µm`
  }
  return `${distanceMM.toFixed(distanceMM < 10 ? 2 : 1)} mm`
}

function slice2DToWorldMM(
  point2D: NvSlidePoint,
  slicePosition: number,
  axes: readonly [number, number, number],
): [number, number, number] {
  const [uAxis, vAxis, normalAxis] = axes
  const mm: [number, number, number] = [0, 0, 0]
  mm[uAxis] = point2D.x
  mm[vAxis] = point2D.y
  mm[normalAxis] = slicePosition
  return mm
}

function slice2DToPlaneMM(
  point2D: NvSlidePoint,
  axes: readonly [number, number, number],
  planeNormal: ArrayLike<number>,
  planePoint: ArrayLike<number>,
): [number, number, number] {
  const [uAxis, vAxis, normalAxis] = axes
  const mm: [number, number, number] = [0, 0, 0]
  mm[uAxis] = point2D.x
  mm[vAxis] = point2D.y
  const normalComponent = planeNormal[normalAxis]
  if (Math.abs(normalComponent) > 1e-10) {
    const offset =
      planeNormal[uAxis] * (point2D.x - planePoint[uAxis]) +
      planeNormal[vAxis] * (point2D.y - planePoint[vAxis])
    mm[normalAxis] = planePoint[normalAxis] - offset / normalComponent
  } else {
    mm[normalAxis] = planePoint[normalAxis]
  }
  return mm
}

function projectWorldMMToTileCanvas(
  mm: readonly [number, number, number],
  mvp: ArrayLike<number>,
  ltwh: ArrayLike<number>,
): NvSlidePoint | null {
  const x = mvp[0] * mm[0] + mvp[4] * mm[1] + mvp[8] * mm[2] + mvp[12]
  const y = mvp[1] * mm[0] + mvp[5] * mm[1] + mvp[9] * mm[2] + mvp[13]
  const w = mvp[3] * mm[0] + mvp[7] * mm[1] + mvp[11] * mm[2] + mvp[15]
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null
  const ndcX = x / w
  const ndcY = y / w
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null
  return {
    x: ltwh[0] + (ndcX + 1) * 0.5 * ltwh[2],
    y: ltwh[1] + (1 - ndcY) * 0.5 * ltwh[3],
  }
}

function slicePlaneToleranceMM(
  planeNormal: ArrayLike<number>,
  voxelSpacingMM?: readonly [number, number, number] | null,
): number {
  if (
    !voxelSpacingMM ||
    !(voxelSpacingMM[0] > 0) ||
    !(voxelSpacingMM[1] > 0) ||
    !(voxelSpacingMM[2] > 0)
  ) {
    return 0.5
  }
  // Match NiiVue's slice-plane tolerance (`0.5 / |grad_k · n|` along the voxel
  // axis best aligned with the plane normal), assuming axis-aligned voxel axes.
  let bestAlignment = -1
  let bestInvSpacing = 0
  for (let axis = 0; axis < 3; axis++) {
    const alignment = Math.abs(planeNormal[axis])
    if (alignment > bestAlignment) {
      bestAlignment = alignment
      bestInvSpacing = alignment / voxelSpacingMM[axis]
    }
  }
  if (!Number.isFinite(bestInvSpacing) || bestInvSpacing <= 0) return 0.5
  return (0.5 / bestInvSpacing) * (1 + 1e-6) + Number.EPSILON
}

/**
 * Pick the nearest visible measureLine annotation on the given 2D slice tiles.
 * Used as a fallback when an annotation was committed after the last rendered
 * frame and NiiVue's cached `annotationScreenShapes` has not caught up yet.
 * Measures to the segment centre line within the clicked tile rect (slightly
 * stricter than NiiVue's stroked-polygon hit test).
 */
export function pickMeasurementAnnotationOnTiles(
  point: NvSlidePoint,
  annotations: readonly SliceMeasureAnnotation[],
  tiles: readonly SliceTileProjection[],
  hitRadiusPx: number,
  voxelSpacingMM?: readonly [number, number, number] | null,
): MeasurementAnnotationPick | null {
  if (!Number.isFinite(hitRadiusPx) || hitRadiusPx < 0) return null
  let best: MeasurementAnnotationPick | null = null
  for (const tile of tiles) {
    const axes = SLICE_WORLD_AXES[tile.axCorSag]
    const ltwh = tile.leftTopWidthHeight
    const mvp = tile.mvpMatrix
    const planeNormal = tile.planeNormal
    const planePoint = tile.planePoint
    if (
      !axes ||
      !ltwh ||
      ltwh.length < 4 ||
      !mvp ||
      mvp.length < 16 ||
      !planeNormal ||
      planeNormal.length < 3 ||
      !planePoint ||
      planePoint.length < 3
    ) {
      continue
    }
    const left = ltwh[0]
    const top = ltwh[1]
    const width = ltwh[2]
    const height = ltwh[3]
    if (!(width > 0) || !(height > 0)) continue
    if (
      point.x < left ||
      point.x > left + width ||
      point.y < top ||
      point.y > top + height
    ) {
      continue
    }
    const planeTolerance = slicePlaneToleranceMM(planeNormal, voxelSpacingMM)
    for (const [index, annotation] of annotations.entries()) {
      if (
        annotation.sliceType !== tile.axCorSag ||
        annotation.shape?.type !== 'measureLine'
      ) {
        continue
      }
      const { start: shapeStart, end: shapeEnd } = annotation.shape
      if (shapeStart.x === shapeEnd.x && shapeStart.y === shapeEnd.y) {
        continue
      }
      const anchorMM =
        annotation.anchorMM ??
        slice2DToWorldMM(shapeStart, annotation.slicePosition, axes)
      const planeDistance = Math.abs(
        (anchorMM[0] - planePoint[0]) * planeNormal[0] +
          (anchorMM[1] - planePoint[1]) * planeNormal[1] +
          (anchorMM[2] - planePoint[2]) * planeNormal[2],
      )
      if (planeDistance > planeTolerance) continue
      const start = projectWorldMMToTileCanvas(
        slice2DToPlaneMM(shapeStart, axes, planeNormal, planePoint),
        mvp,
        ltwh,
      )
      const end = projectWorldMMToTileCanvas(
        slice2DToPlaneMM(shapeEnd, axes, planeNormal, planePoint),
        mvp,
        ltwh,
      )
      if (!start || !end) continue
      const distance = distanceToSegment(point, { start, end })
      if (distance <= hitRadiusPx && (!best || distance < best.distance)) {
        best = { index, distance }
      }
    }
  }
  return best
}
