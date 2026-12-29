import type { Shape3 } from './logical_volume'

export type CoordinateSystemRef = string | { name?: string; path?: string }

export interface CoordinateTransform {
  type: string
  scale?: number[]
  translation?: number[]
  transformations?: CoordinateTransform[]
  input?: CoordinateSystemRef
  output?: CoordinateSystemRef
}

export interface FlattenedCoordinateTransforms {
  steps: CoordinateTransform[]
  unsupportedTypes: string[]
  hasScale: boolean
}

export interface SpatialTransformInspection {
  spacing: Shape3
  translation: Shape3
  hasScale: boolean
  unsupportedTypes: string[]
}
export interface MosaicBlockInput {
  id: string
  shape: Shape3
  spacing: Shape3
  translation: Shape3
}

export interface MosaicBlockLayout extends MosaicBlockInput {
  voxelOrigin: Shape3
}

export interface MosaicLayout {
  shape: Shape3
  spacing: Shape3
  worldOrigin: Shape3
  blocks: MosaicBlockLayout[]
}

/**
 * Return a collision-free identity for the exact ordered set of mosaic stores.
 * Length prefixes avoid ambiguous joins while retaining the full store URLs.
 */
export function translatedMosaicId(storeIds: readonly string[]): string {
  return `translated-mosaic:${storeIds
    .map((storeId) => `${storeId.length}:${storeId}`)
    .join('|')}`
}

/** NiiVue's streamed-brick cache must not share bricks between pyramid levels. */
export function translatedMosaicVolumeId(
  sourceId: string,
  level: number,
): string {
  return `${sourceId}:L${level}`
}

function close(left: number, right: number): boolean {
  return Math.abs(left - right) <= Math.max(1e-9, Math.abs(right) * 1e-6)
}

const MAX_SEQUENCE_DEPTH = 16

function collectFlattenedTransforms(
  transforms: readonly CoordinateTransform[] | undefined,
  steps: CoordinateTransform[],
  unsupported: Set<string>,
  depth: number,
): void {
  if (!transforms) return
  for (const transform of transforms) {
    if (!transform || typeof transform.type !== 'string') continue
    const kind = transform.type.trim().toLowerCase()
    if (kind === 'identity') continue
    if (kind === 'sequence') {
      if (
        depth >= MAX_SEQUENCE_DEPTH ||
        !Array.isArray(transform.transformations)
      ) {
        unsupported.add('sequence')
        continue
      }
      collectFlattenedTransforms(
        transform.transformations,
        steps,
        unsupported,
        depth + 1,
      )
      continue
    }
    if (
      kind === 'scale' &&
      Array.isArray(transform.scale) &&
      transform.scale.length > 0
    ) {
      steps.push(transform)
      continue
    }
    if (
      kind === 'translation' &&
      Array.isArray(transform.translation) &&
      transform.translation.length > 0
    ) {
      steps.push(transform)
      continue
    }
    unsupported.add(kind || 'unknown')
  }
}

/**
 * Flatten NGFF 0.4/0.5 and RFC-5 `sequence` transforms into ordered primitive
 * scale/translation steps and report any unsupported transform types.
 */
export function flattenCoordinateTransforms(
  transforms: readonly CoordinateTransform[] | undefined,
): FlattenedCoordinateTransforms {
  const steps: CoordinateTransform[] = []
  const unsupported = new Set<string>()
  collectFlattenedTransforms(transforms, steps, unsupported, 0)
  const unsupportedTypes = [...unsupported]
  const hasScale =
    unsupportedTypes.length === 0 &&
    steps.some(
      (transform) =>
        transform.type.trim().toLowerCase() === 'scale' &&
        Array.isArray(transform.scale) &&
        transform.scale.length > 0,
    )
  return { steps, unsupportedTypes, hasScale }
}

/**
 * Extract a trimmed coordinate-system name from either a string (NGFF RFC-5)
 * or an object `{ name, path }` (NGFF 0.6 draft). Returns undefined when
 * absent or empty.
 */
export function coordinateSystemName(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (value && typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name
    if (typeof name === 'string') {
      const trimmed = name.trim()
      return trimmed || undefined
    }
  }
  return undefined
}

/**
 * Distinguish RFC-5 coordinate-system-tagged transform lists (which may map
 * into multiple alternative output systems) from sequential NGFF 0.4/0.5 lists.
 */
export function selectCoordinateTransforms(
  datasetTransforms: readonly CoordinateTransform[] | undefined,
  multiscaleTransforms?: readonly CoordinateTransform[] | undefined,
  targetOutput?: CoordinateSystemRef,
): Array<CoordinateTransform[] | undefined> {
  const datasetHasOutput = Boolean(
    datasetTransforms?.some((transform) => coordinateSystemName(transform.output)),
  )
  let selectedDataset: CoordinateTransform[] | undefined = datasetTransforms
    ? [...datasetTransforms]
    : undefined
  let currentOutput = coordinateSystemName(targetOutput)

  if (datasetHasOutput && datasetTransforms) {
    const matched = currentOutput
      ? datasetTransforms.find(
          (transform) => coordinateSystemName(transform.output) === currentOutput,
        )
      : undefined
    const chosen =
      matched ??
      datasetTransforms.find((transform) => coordinateSystemName(transform.output))
    if (chosen) {
      selectedDataset = [chosen]
      currentOutput = coordinateSystemName(chosen.output) ?? currentOutput
    }
  }

  let selectedMultiscale: CoordinateTransform[] | undefined = multiscaleTransforms
    ? [...multiscaleTransforms]
    : undefined
  const multiscaleHasSystems = Boolean(
    multiscaleTransforms?.some(
      (transform) =>
        coordinateSystemName(transform.input) || coordinateSystemName(transform.output),
    ),
  )
  if (multiscaleHasSystems && multiscaleTransforms) {
    const chained: CoordinateTransform[] = []
    let cursor = currentOutput
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const next = multiscaleTransforms.find(
        (transform) => coordinateSystemName(transform.input) === cursor,
      )
      if (!next) break
      chained.push(next)
      cursor = coordinateSystemName(next.output)
    }
    if (chained.length > 0) {
      selectedMultiscale = chained
    } else if (datasetHasOutput) {
      selectedMultiscale = []
    } else {
      const firstTagged = multiscaleTransforms.find((transform) =>
        coordinateSystemName(transform.output),
      )
      selectedMultiscale = firstTagged ? [firstTagged] : [...multiscaleTransforms]
    }
  }

  return [selectedDataset, selectedMultiscale]
}

/**
 * Compose NGFF transforms (including RFC-5 `sequence` transforms) in
 * application order and return X/Y/Z in mm plus unsupported transform diagnostics.
 */
export function inspectSpatialTransformMm(
  transformSequences: Array<readonly CoordinateTransform[] | undefined>,
  axisUnits: number[],
  spatialIndices?: readonly [number, number, number],
): SpatialTransformInspection {
  const flattened = transformSequences.map((sequence) =>
    flattenCoordinateTransforms(sequence),
  )
  const unsupportedSet = new Set<string>()
  for (const item of flattened) {
    for (const type of item.unsupportedTypes) unsupportedSet.add(type)
  }
  const unsupportedTypes = [...unsupportedSet]
  if (unsupportedTypes.length > 0) {
    return {
      spacing: [1, 1, 1],
      translation: [0, 0, 0],
      hasScale: false,
      unsupportedTypes,
    }
  }
  const transforms = flattened.flatMap((item) => item.steps)
  const hasScale = flattened.some((item) => item.hasScale)
  const maxSpatialIndex = spatialIndices ? Math.max(...spatialIndices) + 1 : 3
  const dimensions = Math.max(
    3,
    maxSpatialIndex,
    axisUnits.length,
    ...transforms.flatMap((transform) => [
      transform.scale?.length ?? 0,
      transform.translation?.length ?? 0,
    ]),
  )
  const scale = Array.from({ length: dimensions }, () => 1)
  const translation = Array.from({ length: dimensions }, () => 0)
  for (const transform of transforms) {
    const kind = transform.type.trim().toLowerCase()
    if (kind === 'scale') {
      for (let axis = 0; axis < dimensions; axis++) {
        const factor = transform.scale?.[axis] ?? 1
        scale[axis] *= factor
        translation[axis] *= factor
      }
    } else if (kind === 'translation') {
      for (let axis = 0; axis < dimensions; axis++) {
        translation[axis] += transform.translation?.[axis] ?? 0
      }
    }
  }
  const units = Array.from(
    { length: dimensions },
    (_, axis) => axisUnits[axis] ?? 1,
  )
  const [xIndex, yIndex, zIndex] = spatialIndices ?? [
    dimensions - 1,
    dimensions - 2,
    dimensions - 3,
  ]
  return {
    spacing: [
      scale[xIndex]! * (units[xIndex] ?? 1),
      scale[yIndex]! * (units[yIndex] ?? 1),
      scale[zIndex]! * (units[zIndex] ?? 1),
    ],
    translation: [
      translation[xIndex]! * (units[xIndex] ?? 1),
      translation[yIndex]! * (units[yIndex] ?? 1),
      translation[zIndex]! * (units[zIndex] ?? 1),
    ],
    hasScale,
    unsupportedTypes: [],
  }
}

/** Compose NGFF transforms in application order and return X/Y/Z in mm. */
export function spatialTransformMm(
  transformSequences: Array<readonly CoordinateTransform[] | undefined>,
  axisUnits: number[],
  spatialIndices?: readonly [number, number, number],
): { spacing: Shape3; translation: Shape3 } {
  const { spacing, translation } = inspectSpatialTransformMm(
    transformSequences,
    axisUnits,
    spatialIndices,
  )
  return { spacing, translation }
}

/**
 * A translated grid can straddle two native chunks at every tile boundary.
 * Split large tiles along that axis so one half can paint as soon as its
 * own chunk arrives. Single-chunk strips have no interior seam to split.
 */
export function mosaicTileShape(
  chunkShape: Shape3,
  blocks: readonly MosaicBlockLayout[],
): Shape3 {
  return chunkShape.map((size, axis) => {
    if (size < 128 || size % 2 !== 0) return size
    const shifted = blocks.some(({ shape, voxelOrigin }) =>
      shape[axis] > size && voxelOrigin[axis] % size !== 0,
    )
    return shifted ? size / 2 : size
  }) as Shape3
}

export function layoutTranslatedBlocks(
  inputs: MosaicBlockInput[],
): MosaicLayout {
  if (inputs.length < 2) {
    throw new Error('A translated mosaic needs at least two OME-Zarr stores')
  }
  const spacing = inputs[0]?.spacing
  if (!spacing) throw new Error('The translated mosaic has no blocks')
  for (const block of inputs) {
    for (let axis = 0; axis < 3; axis++) {
      if (!close(block.spacing[axis], spacing[axis])) {
        throw new Error(
          `Store ${block.id} has spacing ${block.spacing.join(' x ')} mm; all translated stores must use ${spacing.join(' x ')} mm at the selected level`,
        )
      }
    }
  }
  const worldOrigin = [0, 1, 2].map((axis) =>
    Math.min(...inputs.map((block) => block.translation[axis])),
  ) as Shape3
  const blocks = inputs.map((block): MosaicBlockLayout => {
    const voxelOrigin = block.translation.map((translation, axis) => {
      const voxel = (translation - worldOrigin[axis]) / spacing[axis]
      // Round off unit-conversion noise once, before both window selection
      // and interpolation. Even a tiny remainder can cross a chunk boundary.
      const nearest = Math.round(voxel)
      return Math.abs(voxel - nearest) < 1e-9 ? nearest : voxel
    }) as Shape3
    return { ...block, voxelOrigin }
  })
  const shape = [0, 1, 2].map((axis) =>
    Math.ceil(
      Math.max(
        ...blocks.map((block) => block.voxelOrigin[axis] + block.shape[axis]),
      ),
    ),
  ) as Shape3
  return { shape, spacing: [...spacing], worldOrigin, blocks }
}
