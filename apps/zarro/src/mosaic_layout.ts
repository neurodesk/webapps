import type { Shape3 } from './logical_volume'

export interface CoordinateTransform {
  type: string
  scale?: number[]
  translation?: number[]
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

/** Compose NGFF transforms in application order and return X/Y/Z in mm. */
export function spatialTransformMm(
  transformSequences: Array<CoordinateTransform[] | undefined>,
  axisUnits: number[],
  spatialIndices?: readonly [number, number, number],
): { spacing: Shape3; translation: Shape3 } {
  const transforms = transformSequences.flatMap((sequence) => sequence ?? [])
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
    if (transform.type === 'scale') {
      for (let axis = 0; axis < dimensions; axis++) {
        const factor = transform.scale?.[axis] ?? 1
        scale[axis] *= factor
        translation[axis] *= factor
      }
    } else if (transform.type === 'translation') {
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
  }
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
