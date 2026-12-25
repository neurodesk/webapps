import * as zarr from 'zarrita'
import type { Shape3 } from './logical_volume.ts'
import {
  coordinateSystemName,
  flattenCoordinateTransforms,
  selectCoordinateTransforms,
  type CoordinateTransform,
} from './mosaic_layout.ts'
import type { NgffAxisMetadata } from './rgb_omezarr.ts'

export type RawNgffAxis = NgffAxisMetadata | string

export interface NgffCoordinateSystem {
  name?: string
  axes?: RawNgffAxis[]
}

export interface NgffMultiscaleAxesSource {
  axes?: RawNgffAxis[]
  coordinateSystems?: NgffCoordinateSystem[]
}

export interface NormalizedNgffAxis {
  name: string
  type?: string
  unit?: string
}

export interface OmezarrAxisLayout {
  ndim: number
  xAxis: number
  yAxis: number
  zAxis: number
  channelAxis: number | null
  /** Dimension indices inside a 3-slice zarrita Chunk corresponding to [z, y, x]. */
  viewOrder: readonly [number, number, number]
  isNative3dZyx: boolean
  unitsMm: number[]
  /** One-line diagnostic when axes metadata fell back to trailing z, y, x. */
  fallbackNote: string | null
}

export interface LevelSpacingInput {
  shape: Shape3
  spacing: Shape3
  hasDatasetScale: boolean
}

function inferAxisType(name: string): string | undefined {
  if (name === 'x' || name === 'y' || name === 'z') return 'space'
  if (name === 'c' || name === 'channel' || name === 'ch') return 'channel'
  if (name === 't' || name === 'time') return 'time'
  return undefined
}

function isChannelAxis(axis: NormalizedNgffAxis): boolean {
  return (
    axis.type === 'channel' ||
    axis.name === 'c' ||
    axis.name === 'channel' ||
    axis.name === 'ch'
  )
}

function isTimeAxis(axis: NormalizedNgffAxis): boolean {
  return axis.type === 'time' || axis.name === 't' || axis.name === 'time'
}

export function unitToMm(unit: string | undefined): number {
  switch (unit?.toLowerCase()) {
    case 'angstrom':
    case 'å':
      return 1e-7
    case 'nanometer':
    case 'nm':
      return 1e-6
    case 'micrometer':
    case 'micron':
    case 'µm':
    case 'μm':
    case 'um':
      return 1e-3
    case 'millimeter':
    case 'mm':
      return 1
    case 'centimeter':
    case 'cm':
      return 10
    case 'meter':
    case 'm':
      return 1000
    default:
      return 1
  }
}

/**
 * Read Zarr v3 dimension names from a Zarrita Array (`dimensionNames`) with a
 * raw-metadata (`dimension_names`) fallback.
 */
export function dimensionNamesFromArray(
  array: { dimensionNames?: unknown; dimension_names?: unknown } | null | undefined,
): readonly (string | null)[] | null {
  if (!array) return null
  if (Array.isArray(array.dimensionNames)) {
    return array.dimensionNames as readonly (string | null)[]
  }
  if (Array.isArray(array.dimension_names)) {
    return array.dimension_names as readonly (string | null)[]
  }
  return null
}

/** Resolve the RFC-5 coordinate system name matching a dataset's transforms. */
export function preferredCoordinateSystemName(
  multiscale: NgffMultiscaleAxesSource | undefined,
  datasetTransforms?: readonly CoordinateTransform[],
): string | undefined {
  const systems = multiscale?.coordinateSystems
  if (!systems || systems.length === 0) return undefined
  const outputNames =
    datasetTransforms
      ?.map((transform) => coordinateSystemName(transform.output))
      .filter((name): name is string => Boolean(name)) ?? []
  const matched = outputNames
    .map((outputName) =>
      systems.find(
        (system) => coordinateSystemName(system.name) === outputName && system.axes?.length,
      ),
    )
    .find((system) => Boolean(system))
  const chosen = matched ?? systems.find((system) => system.axes && system.axes.length > 0)
  return coordinateSystemName(chosen?.name) ?? outputNames[0]
}

/**
 * Extract raw axes metadata from NGFF 0.3–0.5 `multiscale.axes`, RFC-5 /
 * `0.4-zarr3` `multiscale.coordinateSystems[].axes`, or Zarr v3 array
 * `dimensionNames` / `dimension_names`. Returns undefined for NGFF 0.1–0.2 stores with no axes.
 */
export function axesFromMultiscale(
  multiscale: NgffMultiscaleAxesSource | undefined,
  datasetTransforms?: readonly CoordinateTransform[],
  dimensionNames?: readonly (string | null)[] | null,
): readonly RawNgffAxis[] | undefined {
  if (multiscale?.axes && multiscale.axes.length > 0) {
    return multiscale.axes
  }
  const systems = multiscale?.coordinateSystems
  if (systems && systems.length > 0) {
    const outputName = preferredCoordinateSystemName(multiscale, datasetTransforms)
    const matched = outputName
      ? systems.find(
          (system) => coordinateSystemName(system.name) === outputName && system.axes?.length,
        )
      : undefined
    const chosen = matched ?? systems.find((system) => system.axes && system.axes.length > 0)
    if (chosen?.axes && chosen.axes.length > 0) {
      return chosen.axes
    }
  }
  if (
    dimensionNames &&
    dimensionNames.length > 0 &&
    dimensionNames.every((name): name is string => typeof name === 'string' && name.trim().length > 0)
  ) {
    return dimensionNames
  }
  return undefined
}

export function normalizeNgffAxes(
  rawAxes: readonly RawNgffAxis[] | undefined,
): NormalizedNgffAxis[] | null {
  if (!rawAxes || rawAxes.length === 0) return null
  return rawAxes.map((axis) => {
    if (typeof axis === 'string') {
      const name = axis.trim().toLowerCase()
      return { name, type: inferAxisType(name) }
    }
    const name = typeof axis.name === 'string' ? axis.name.trim().toLowerCase() : ''
    const type =
      typeof axis.type === 'string' && axis.type.trim()
        ? axis.type.trim().toLowerCase()
        : inferAxisType(name)
    return {
      name,
      type,
      unit: typeof axis.unit === 'string' ? axis.unit : undefined,
    }
  })
}

function buildAxisLayout(
  ndim: number,
  xAxis: number,
  yAxis: number,
  zAxis: number,
  channelAxis: number | null,
  unitsMm: number[],
  fallbackNote: string | null = null,
): OmezarrAxisLayout {
  const slicedAxes = [xAxis, yAxis, zAxis].sort((a, b) => a - b)
  const viewOrder: readonly [number, number, number] = [
    slicedAxes.indexOf(zAxis),
    slicedAxes.indexOf(yAxis),
    slicedAxes.indexOf(xAxis),
  ]
  return {
    ndim,
    xAxis,
    yAxis,
    zAxis,
    channelAxis,
    viewOrder,
    isNative3dZyx: ndim === 3 && zAxis === 0 && yAxis === 1 && xAxis === 2,
    unitsMm,
    fallbackNote,
  }
}

function resolveChannelAxis(
  axes: readonly NormalizedNgffAxis[] | null,
  ndim: number,
  xAxis: number,
  yAxis: number,
  zAxis: number,
): number | null {
  const spatial = new Set([xAxis, yAxis, zAxis])
  if (axes && axes.length === ndim) {
    for (let i = 0; i < axes.length; i++) {
      if (!spatial.has(i) && isChannelAxis(axes[i]!)) {
        return i
      }
    }
  }
  const candidate = Math.min(xAxis, yAxis, zAxis) - 1
  if (candidate < 0) return null
  if (axes && axes.length === ndim && isTimeAxis(axes[candidate]!)) {
    return null
  }
  return candidate
}

function alignedUnitsMm(
  axes: readonly NormalizedNgffAxis[] | null,
  ndim: number,
): number[] {
  if (!axes || axes.length === 0) {
    return Array.from({ length: ndim }, () => 1)
  }
  if (axes.length === ndim) {
    return axes.map((axis) => unitToMm(axis.unit))
  }
  const units = Array.from({ length: ndim }, () => 1)
  const count = Math.min(axes.length, ndim)
  for (let i = 0; i < count; i++) {
    const axis = axes[axes.length - count + i]!
    units[ndim - count + i] = unitToMm(axis.unit)
  }
  return units
}

/**
 * Resolve X, Y, Z, and optional channel dimension indices from NGFF axes
 * metadata (0.3 string axes, 0.4/0.5 object axes, RFC-5 coordinateSystems,
 * Zarr v3 dimension_names, or 0.1/0.2 implicit TCZYX).
 *
 * Refuses only when the array has fewer than 3 dimensions, declares duplicate
 * x/y/z axes, or positively declares x and y with no third spatial axis (e.g.
 * t,y,x or c,y,x). Unrecognised or mismatched axis lists fall back to the last
 * three dimensions as z, y, x and record a one-line `fallbackNote` for the log.
 */
export function resolveOmezarrAxisLayout(
  rawAxes: readonly RawNgffAxis[] | undefined,
  ndim: number,
): OmezarrAxisLayout {
  const axes = normalizeNgffAxes(rawAxes)
  if (ndim < 3) {
    if (axes) {
      const declared = axes.map((axis) => axis.name || axis.type || '?').join(', ')
      throw new Error(
        `OME-Zarr store has axes (${declared}) with ${ndim} dimension(s); Zarro requires a 3D volume with x, y, and z spatial axes`,
      )
    }
    throw new Error(
      `OME-Zarr array has ${ndim} dimension(s); Zarro requires a 3D volume with x, y, and z spatial axes`,
    )
  }

  if (!axes) {
    const xAxis = ndim - 1
    const yAxis = ndim - 2
    const zAxis = ndim - 3
    const channelAxis = resolveChannelAxis(null, ndim, xAxis, yAxis, zAxis)
    return buildAxisLayout(ndim, xAxis, yAxis, zAxis, channelAxis, alignedUnitsMm(null, ndim))
  }

  const declared = axes.map((axis) => axis.name || axis.type || '?').join(', ')
  if (axes.length !== ndim) {
    const xAxis = ndim - 1
    const yAxis = ndim - 2
    const zAxis = ndim - 3
    const channelAxis = resolveChannelAxis(null, ndim, xAxis, yAxis, zAxis)
    const fallbackNote = `Axis names (${declared}) are not known for ${ndim} dimensions; using the last three dimensions as z, y, x`
    return buildAxisLayout(
      ndim,
      xAxis,
      yAxis,
      zAxis,
      channelAxis,
      alignedUnitsMm(axes, ndim),
      fallbackNote,
    )
  }

  const xIndices: number[] = []
  const yIndices: number[] = []
  const zIndices: number[] = []
  const spaceIndices: number[] = []

  for (let i = 0; i < axes.length; i++) {
    const axis = axes[i]!
    if (axis.name === 'x') xIndices.push(i)
    if (axis.name === 'y') yIndices.push(i)
    if (axis.name === 'z') zIndices.push(i)
    if (axis.type === 'space' || axis.name === 'x' || axis.name === 'y' || axis.name === 'z') {
      spaceIndices.push(i)
    }
  }

  if (xIndices.length > 1 || yIndices.length > 1 || zIndices.length > 1) {
    throw new Error(
      `OME-Zarr store declares duplicate spatial axes (${declared}); Zarro requires unique x, y, and z axes`,
    )
  }

  const unitsMm = alignedUnitsMm(axes, ndim)

  if (xIndices.length === 1 && yIndices.length === 1 && zIndices.length === 1) {
    const xAxis = xIndices[0]!
    const yAxis = yIndices[0]!
    const zAxis = zIndices[0]!
    const channelAxis = resolveChannelAxis(axes, ndim, xAxis, yAxis, zAxis)
    return buildAxisLayout(ndim, xAxis, yAxis, zAxis, channelAxis, unitsMm)
  }

  if (xIndices.length === 1 && yIndices.length === 1 && zIndices.length === 0) {
    const xAxis = xIndices[0]!
    const yAxis = yIndices[0]!
    const otherSpace = spaceIndices.filter((i) => i !== xAxis && i !== yAxis)
    if (otherSpace.length === 1) {
      const zAxis = otherSpace[0]!
      const channelAxis = resolveChannelAxis(axes, ndim, xAxis, yAxis, zAxis)
      return buildAxisLayout(ndim, xAxis, yAxis, zAxis, channelAxis, unitsMm)
    }
    const remaining = axes.filter((_, i) => i !== xAxis && i !== yAxis)
    if (
      otherSpace.length === 0 &&
      remaining.every((axis) => isTimeAxis(axis) || isChannelAxis(axis))
    ) {
      throw new Error(
        `OME-Zarr store has axes (${declared}) with 2 spatial axes (y, x); Zarro requires a 3D volume with x, y, and z spatial axes`,
      )
    }
  }

  if (
    xIndices.length === 0 &&
    yIndices.length === 0 &&
    zIndices.length === 0 &&
    spaceIndices.length === 3
  ) {
    const zAxis = spaceIndices[0]!
    const yAxis = spaceIndices[1]!
    const xAxis = spaceIndices[2]!
    const channelAxis = resolveChannelAxis(axes, ndim, xAxis, yAxis, zAxis)
    return buildAxisLayout(ndim, xAxis, yAxis, zAxis, channelAxis, unitsMm)
  }

  const nonSpatialIndices: number[] = []
  const spatialCandidateIndices: number[] = []
  for (let i = 0; i < axes.length; i++) {
    const axis = axes[i]!
    if (isTimeAxis(axis) || isChannelAxis(axis)) {
      nonSpatialIndices.push(i)
    } else {
      spatialCandidateIndices.push(i)
    }
  }
  if (nonSpatialIndices.length > 0 && spatialCandidateIndices.length < 3) {
    throw new Error(
      `OME-Zarr store has axes (${declared}) with fewer than 3 spatial axes; Zarro requires a 3D volume with 3 spatial axes`,
    )
  }

  const fallbackTriple =
    nonSpatialIndices.length > 0 && spatialCandidateIndices.length >= 3
      ? spatialCandidateIndices.slice(-3)
      : [ndim - 3, ndim - 2, ndim - 1]
  const zAxis = fallbackTriple[0]!
  const yAxis = fallbackTriple[1]!
  const xAxis = fallbackTriple[2]!
  const channelAxis = resolveChannelAxis(axes, ndim, xAxis, yAxis, zAxis)
  const fallbackNote = `Axis names (${declared}) are not known; using the last three dimensions as z, y, x`
  return buildAxisLayout(ndim, xAxis, yAxis, zAxis, channelAxis, unitsMm, fallbackNote)
}

/** Extract [x, y, z] shape or chunk dimensions using the resolved axis layout. */
export function spatialDimensions(
  dims: readonly number[],
  layout: Pick<OmezarrAxisLayout, 'xAxis' | 'yAxis' | 'zAxis'>,
): Shape3 {
  return [dims[layout.xAxis]!, dims[layout.yAxis]!, dims[layout.zAxis]!]
}

/** Build a zarrita selection for a 3D [x, y, z] box on any axis permutation. */
export function buildZarrRegionSelection(
  layout: Pick<OmezarrAxisLayout, 'ndim' | 'xAxis' | 'yAxis' | 'zAxis' | 'channelAxis'>,
  origin: Shape3,
  dims: Shape3,
  channelIndex = 0,
): Array<number | zarr.Slice> {
  const selection: Array<number | zarr.Slice> = Array.from(
    { length: layout.ndim },
    () => 0,
  )
  if (layout.channelAxis !== null) {
    selection[layout.channelAxis] = channelIndex
  }
  selection[layout.xAxis] = zarr.slice(origin[0], origin[0] + dims[0])
  selection[layout.yAxis] = zarr.slice(origin[1], origin[1] + dims[1])
  selection[layout.zAxis] = zarr.slice(origin[2], origin[2] + dims[2])
  return selection
}

function isPositiveIntegerArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'number' && Number.isInteger(entry))
  )
}

/**
 * Convert a zarrita Chunk view into canonical C-order [z, y, x] bytes.
 * Fast-paths C-contiguous views without copying; reorders F-order (v2),
 * TransposeCodec (v3), and permuted spatial axis views (e.g. c,x,y,z).
 */
export function bytesFromZarrView(
  view: unknown,
  layout?: Pick<OmezarrAxisLayout, 'viewOrder'>,
): Uint8Array {
  if (typeof view !== 'object' || view === null || !('data' in view)) {
    throw new Error('OME-Zarr selection returned a scalar instead of a chunk')
  }
  const chunk = view as { data: unknown; shape?: unknown; stride?: unknown }
  const data = chunk.data
  if (!ArrayBuffer.isView(data)) {
    throw new Error('OME-Zarr chunk data is not buffer-backed')
  }

  const shape = isPositiveIntegerArray(chunk.shape) ? chunk.shape : null
  const stride = isPositiveIntegerArray(chunk.stride) ? chunk.stride : null
  if (!shape || !stride || shape.length !== stride.length || shape.length === 0) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }

  const bytesPerElement =
    'BYTES_PER_ELEMENT' in data && typeof data.BYTES_PER_ELEMENT === 'number'
      ? data.BYTES_PER_ELEMENT
      : 1
  const elementCount = data.byteLength / bytesPerElement

  if (shape.length === 3) {
    const [zDim, yDim, xDim] = layout?.viewOrder ?? [0, 1, 2]
    const nz = shape[zDim]!
    const ny = shape[yDim]!
    const nx = shape[xDim]!
    const sz = stride[zDim]!
    const sy = stride[yDim]!
    const sx = stride[xDim]!
    const total = nz * ny * nx
    if (total === 0) return new Uint8Array(0)

    const cContiguous =
      elementCount === total &&
      (nx <= 1 || sx === 1) &&
      (ny <= 1 || sy === nx) &&
      (nz <= 1 || sz === ny * nx)
    if (cContiguous) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    }

    if (data instanceof Uint8Array) {
      const out = new Uint8Array(total)
      let dst = 0
      for (let z = 0; z < nz; z++) {
        const zOff = z * sz
        for (let y = 0; y < ny; y++) {
          const zyOff = zOff + y * sy
          if (sx === 1) {
            out.set(data.subarray(zyOff, zyOff + nx), dst)
            dst += nx
          } else {
            for (let x = 0; x < nx; x++) {
              out[dst++] = data[zyOff + x * sx]!
            }
          }
        }
      }
      return out
    }

    if (data instanceof Uint16Array) {
      const out = new Uint16Array(total)
      let dst = 0
      for (let z = 0; z < nz; z++) {
        const zOff = z * sz
        for (let y = 0; y < ny; y++) {
          const zyOff = zOff + y * sy
          if (sx === 1) {
            out.set(data.subarray(zyOff, zyOff + nx), dst)
            dst += nx
          } else {
            for (let x = 0; x < nx; x++) {
              out[dst++] = data[zyOff + x * sx]!
            }
          }
        }
      }
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
    }

    const srcBytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const outBytes = new Uint8Array(total * bytesPerElement)
    let dstByte = 0
    for (let z = 0; z < nz; z++) {
      const zOff = z * sz
      for (let y = 0; y < ny; y++) {
        const zyOff = zOff + y * sy
        for (let x = 0; x < nx; x++) {
          const srcByte = (zyOff + x * sx) * bytesPerElement
          for (let b = 0; b < bytesPerElement; b++) {
            outBytes[dstByte++] = srcBytes[srcByte + b]!
          }
        }
      }
    }
    return outBytes
  }

  // General N-dimensional fallback for non-3D views.
  let total = 1
  let expectedStride = 1
  let cContiguous = true
  for (let d = shape.length - 1; d >= 0; d--) {
    const dim = shape[d]!
    total *= dim
    if (dim > 1 && stride[d] !== expectedStride) {
      cContiguous = false
    }
    expectedStride *= dim
  }
  if (total === 0) return new Uint8Array(0)
  if (cContiguous && elementCount === total) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }

  const srcBytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  const outBytes = new Uint8Array(total * bytesPerElement)
  const coords = new Array<number>(shape.length).fill(0)
  for (let idx = 0; idx < total; idx++) {
    let srcIndex = 0
    for (let d = 0; d < shape.length; d++) {
      srcIndex += coords[d]! * stride[d]!
    }
    const srcByte = srcIndex * bytesPerElement
    const dstByte = idx * bytesPerElement
    for (let b = 0; b < bytesPerElement; b++) {
      outBytes[dstByte + b] = srcBytes[srcByte + b]!
    }
    for (let d = shape.length - 1; d >= 0; d--) {
      coords[d]!++
      if (coords[d]! < shape[d]!) break
      coords[d] = 0
    }
  }
  return outBytes
}

export function hasScaleTransform(
  transforms: readonly CoordinateTransform[] | undefined,
  targetOutput?: string,
): boolean {
  const [selected] = selectCoordinateTransforms(transforms, undefined, targetOutput)
  return flattenCoordinateTransforms(selected).hasScale
}

export function formatUnsupportedTransformNotice(
  unsupportedTypes: readonly string[],
): string | null {
  const unique = [...new Set(unsupportedTypes.map((type) => type.trim()).filter(Boolean))]
  if (unique.length === 0) return null
  return `Unsupported NGFF transform (${unique.join(', ')}); spacing treated as missing`
}

/**
 * Derive pyramid level spacing from the finest level's shape ratio when an
 * NGFF 0.1–0.3 dataset omits per-level coordinateTransformations.
 */
export function resolvePyramidLevelSpacings(
  levels: readonly LevelSpacingInput[],
): Shape3[] {
  const finest = levels[0]
  if (!finest) return []
  return levels.map((level, index): Shape3 => {
    if (index === 0 || level.hasDatasetScale) {
      return [...level.spacing]
    }
    return [
      finest.spacing[0] * (level.shape[0] > 0 ? finest.shape[0] / level.shape[0] : 1),
      finest.spacing[1] * (level.shape[1] > 0 ? finest.shape[1] / level.shape[1] : 1),
      finest.spacing[2] * (level.shape[2] > 0 ? finest.shape[2] / level.shape[2] : 1),
    ]
  })
}

/**
 * Produce an actionable load error that names the store URL and explains CORS
 * or missing-store failures instead of surfacing raw 'Failed to fetch' or
 * 'Not found: v3 array or group' strings.
 */
export function formatOmezarrLoadError(
  error: unknown,
  storeUrl?: string,
): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (error instanceof Error && error.name === 'AbortError') return raw
  const cleanUrl = storeUrl?.trim() ?? ''
  if (
    (error instanceof TypeError &&
      /(?:failed to fetch|networkerror|load failed|fetch failed)/i.test(raw)) ||
    /^(?:failed to fetch|networkerror when attempting to fetch|load failed)\b/i.test(raw)
  ) {
    const target = cleanUrl || 'the OME-Zarr store'
    return `Cannot fetch ${target} (${raw}). Check that the URL is reachable and the server allows CORS (Access-Control-Allow-Origin).`
  }
  if (
    (error instanceof Error && error.name === 'NodeNotFoundError') ||
    /^Not found:/i.test(raw)
  ) {
    const target = cleanUrl ? ` at ${cleanUrl}` : ''
    return `No OME-Zarr store found${target} (${raw}). Check the URL and verify that zarr.json or .zgroup/.zattrs is served.`
  }
  if (/^Unexpected response status\b/i.test(raw) && cleanUrl && !raw.includes(cleanUrl)) {
    return `Could not read ${cleanUrl}: ${raw}.`
  }
  return raw
}
