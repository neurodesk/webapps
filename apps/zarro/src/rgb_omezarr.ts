export type ColorModel = 'gray' | 'rgb' | 'label'

export interface NgffAxisMetadata {
  name?: string
  type?: string
  unit?: string
}

export interface OmeroChannelMetadata {
  label?: unknown
  color?: unknown
}

export interface OmeroMetadata {
  channels?: OmeroChannelMetadata[]
  rdefs?: {
    model?: unknown
  }
}

export interface ImageLabelColorEntry {
  'label-value'?: unknown
  rgba?: unknown
}

export interface ImageLabelMetadata {
  version?: unknown
  colors?: ImageLabelColorEntry[]
}

export interface ColorDetectionAttributes {
  multiscales?: Array<{
    axes?: Array<NgffAxisMetadata | string>
    coordinateSystems?: Array<{ name?: string; axes?: Array<NgffAxisMetadata | string> }>
  }>
  omero?: OmeroMetadata
  'image-label'?: ImageLabelMetadata
  ome?: {
    multiscales?: Array<{
      axes?: Array<NgffAxisMetadata | string>
      coordinateSystems?: Array<{ name?: string; axes?: Array<NgffAxisMetadata | string> }>
    }>
    omero?: OmeroMetadata
    'image-label'?: ImageLabelMetadata
  }
}

export interface ColorDetectionAxisLayout {
  xAxis: number
  yAxis: number
  zAxis: number
  channelAxis: number | null
}

export interface LabelColorTable {
  maxId: number
  /** Dense RGBA bytes indexed by labelId * 4 for 0 <= labelId <= maxId. */
  rgbaById: Uint8Array
  /** 1 if labelId was declared in image-label.colors, else 0. */
  present: Uint8Array
}

const RGB_CHANNEL_COLORS = ['FF0000', '00FF00', '0000FF'] as const
const RGB_CHANNEL_LABEL_PATTERNS = [
  /^(r|red|channel[\s_-]*0|ch[\s_-]*0)$/i,
  /^(g|green|channel[\s_-]*1|ch[\s_-]*1)$/i,
  /^(b|blue|channel[\s_-]*2|ch[\s_-]*2)$/i,
] as const

function normalizeHexColor(color: unknown): string {
  if (typeof color !== 'string') return ''
  return color.trim().replace(/^#/, '').toUpperCase()
}

function isRgbChannelLabel(label: unknown, index: number): boolean {
  if (label === undefined || label === null) return true
  if (typeof label !== 'string') return false
  const trimmed = label.trim()
  if (!trimmed) return true
  return RGB_CHANNEL_LABEL_PATTERNS[index]!.test(trimmed)
}

function clampByte(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(255, Math.round(value)))
}

/**
 * Parse NGFF 0.5 / 0.4 `image-label.colors` into a dense RGBA lookup table.
 * Returns null if no valid label color entries are declared.
 */
export function parseImageLabelLut(
  attrs: ColorDetectionAttributes | undefined,
): LabelColorTable | null {
  const imageLabel = attrs?.ome?.['image-label'] ?? attrs?.['image-label']
  const colors = imageLabel?.colors
  if (!Array.isArray(colors) || colors.length === 0) return null

  const entries: Array<[number, number, number, number]> = []
  let maxId = 0
  for (const entry of colors) {
    if (!entry || typeof entry !== 'object') continue
    const id = entry['label-value']
    const rgba = entry.rgba
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id < 0 ||
      id > 65535 ||
      !Array.isArray(rgba) ||
      rgba.length < 3
    ) {
      continue
    }
    const r = clampByte(rgba[0])
    const g = clampByte(rgba[1])
    const b = clampByte(rgba[2])
    entries.push([id, r, g, b])
    if (id > maxId) maxId = id
  }
  if (entries.length === 0) return null

  const rgbaById = new Uint8Array((maxId + 1) * 4)
  const present = new Uint8Array(maxId + 1)
  // Background label 0 renders as opaque dark canvas on standalone label panes.
  rgbaById[3] = 255
  present[0] = 1
  for (const [id, r, g, b] of entries) {
    const o = id * 4
    if (id === 0) {
      rgbaById[o] = 0
      rgbaById[o + 1] = 0
      rgbaById[o + 2] = 0
      rgbaById[o + 3] = 255
    } else {
      rgbaById[o] = r
      rgbaById[o + 1] = g
      rgbaById[o + 2] = b
      rgbaById[o + 3] = 255
    }
    present[id] = 1
  }
  return { maxId, rgbaById, present }
}

/** Map categorical uint8/uint16 label IDs to interleaved RGBA bytes via a LUT. */
export function labelIdsToRgba(
  ids: Uint8Array | Uint16Array,
  lut: LabelColorTable,
): Uint8Array {
  const count = ids.length
  const rgba = new Uint8Array(count * 4)
  const { maxId, rgbaById, present } = lut
  for (let i = 0; i < count; i++) {
    const id = ids[i]!
    const o = i * 4
    if (id <= maxId && present[id] === 1) {
      const lo = id * 4
      rgba[o] = rgbaById[lo]!
      rgba[o + 1] = rgbaById[lo + 1]!
      rgba[o + 2] = rgbaById[lo + 2]!
      rgba[o + 3] = rgbaById[lo + 3]!
    } else if (id === 0) {
      rgba[o + 3] = 255
    } else {
      // Deterministic visible fallback color for any unmapped non-zero label ID.
      rgba[o] = ((id * 67) % 200) + 55
      rgba[o + 1] = ((id * 131) % 200) + 55
      rgba[o + 2] = ((id * 197) % 200) + 55
      rgba[o + 3] = 255
    }
  }
  return rgba
}

/**
 * Detect whether an OME-Zarr store represents:
 * - 'label': NGFF image-label categorical volume (uint8/uint16) with LUT colors
 * - 'rgb': true 3-channel uint8 RGB imagery (4D [3,z,y,x] or 5D [1,3,z,y,x])
 *   explicitly marked with OMERO rdefs.model='color', FF0000/00FF00/0000FF, and
 *   non-fluorescence channel labels across every pyramid level
 * - 'gray': scalar or multi-channel fluorescence (channel 0 grayscale)
 */
export function detectOmezarrColorModel(
  attrs: ColorDetectionAttributes | undefined,
  levelShapes: readonly (readonly number[])[],
  dtype: string,
  resolvedLayouts?: readonly ColorDetectionAxisLayout[],
): ColorModel {
  if (levelShapes.length === 0) return 'gray'
  const multiscale =
    attrs?.ome?.multiscales?.[0] ?? attrs?.multiscales?.[0]
  const axes =
    multiscale?.axes ??
    multiscale?.coordinateSystems?.find((system) => system.axes && system.axes.length > 0)?.axes

  if (
    (dtype === 'uint8' || dtype === 'uint16') &&
    parseImageLabelLut(attrs) !== null &&
    levelShapes.every((shape) => shape.length === 3)
  ) {
    return 'label'
  }

  if (dtype !== 'uint8') return 'gray'

  const axisName = (axis: NgffAxisMetadata | string | undefined): string | undefined =>
    typeof axis === 'string' ? axis.trim().toLowerCase() : axis?.name?.trim().toLowerCase()
  const axisType = (axis: NgffAxisMetadata | string | undefined): string | undefined =>
    typeof axis === 'string' ? undefined : axis?.type?.trim().toLowerCase()
  const isChannelAxisMeta = (axis: NgffAxisMetadata | string | undefined): boolean => {
    if (!axis) return true
    const type = axisType(axis)
    const name = axisName(axis)
    return type === 'channel' || name === 'c' || name === 'channel' || name === 'ch'
  }
  const isTimeAxisMeta = (axis: NgffAxisMetadata | string | undefined): boolean => {
    if (!axis) return true
    const type = axisType(axis)
    const name = axisName(axis)
    return type === 'time' || name === 't' || name === 'time'
  }

  if (resolvedLayouts && resolvedLayouts.length === levelShapes.length) {
    const layoutsValid = levelShapes.every((shape, levelIndex) => {
      const layout = resolvedLayouts[levelIndex]
      if (!layout || layout.channelAxis === null) return false
      if (shape.length !== 4 && shape.length !== 5) return false
      if (shape[layout.channelAxis] !== 3) return false
      const known = new Set([layout.xAxis, layout.yAxis, layout.zAxis, layout.channelAxis])
      for (let dim = 0; dim < shape.length; dim++) {
        if (!known.has(dim) && shape[dim] !== 1) return false
      }
      if (axes && axes.length === shape.length) {
        if (!isChannelAxisMeta(axes[layout.channelAxis])) return false
        for (let dim = 0; dim < shape.length; dim++) {
          if (!known.has(dim) && !isTimeAxisMeta(axes[dim])) return false
        }
      }
      return true
    })
    if (!layoutsValid) return 'gray'
  } else {
    const is4dRgb = levelShapes.every(
      (shape) => shape.length === 4 && shape[0] === 3,
    )
    const is5dRgb = levelShapes.every(
      (shape) => shape.length === 5 && shape[0] === 1 && shape[1] === 3,
    )
    if (!is4dRgb && !is5dRgb) {
      return 'gray'
    }

    if (axes) {
      if (is4dRgb) {
        if (!isChannelAxisMeta(axes[0])) {
          return 'gray'
        }
      } else if (is5dRgb) {
        if (!isTimeAxisMeta(axes[0]) || !isChannelAxisMeta(axes[1])) {
          return 'gray'
        }
      }
    }
  }

  const omero = attrs?.ome?.omero ?? attrs?.omero
  const model =
    typeof omero?.rdefs?.model === 'string'
      ? omero.rdefs.model.trim().toLowerCase()
      : ''
  if (model !== 'color') {
    return 'gray'
  }
  const channels = omero?.channels
  if (!Array.isArray(channels) || channels.length !== 3) {
    return 'gray'
  }
  for (let index = 0; index < 3; index++) {
    const channel = channels[index]
    if (normalizeHexColor(channel?.color) !== RGB_CHANNEL_COLORS[index]) {
      return 'gray'
    }
    if (!isRgbChannelLabel(channel?.label, index)) {
      return 'gray'
    }
  }
  return 'rgb'
}

/** Pack three planar uint8 RGB buffers into interleaved RGBA (alpha = 255). */
export function rgbPlanesToRgba(
  r: Uint8Array,
  g: Uint8Array,
  b: Uint8Array,
): Uint8Array {
  const count = r.byteLength
  if (g.byteLength !== count || b.byteLength !== count) {
    throw new Error(
      `RGB plane lengths disagree (${r.byteLength}, ${g.byteLength}, ${b.byteLength})`,
    )
  }
  const rgba = new Uint8Array(count * 4)
  for (let i = 0; i < count; i++) {
    const o = i * 4
    rgba[o] = r[i]!
    rgba[o + 1] = g[i]!
    rgba[o + 2] = b[i]!
    rgba[o + 3] = 255
  }
  return rgba
}

/** Pack three planar uint8 RGB buffers into interleaved RGB24 for NIfTI DT_RGB24. */
export function rgbPlanesToRgb24(
  r: Uint8Array,
  g: Uint8Array,
  b: Uint8Array,
): Uint8Array {
  const count = r.byteLength
  if (g.byteLength !== count || b.byteLength !== count) {
    throw new Error(
      `RGB plane lengths disagree (${r.byteLength}, ${g.byteLength}, ${b.byteLength})`,
    )
  }
  const rgb = new Uint8Array(count * 3)
  for (let i = 0; i < count; i++) {
    const o = i * 3
    rgb[o] = r[i]!
    rgb[o + 1] = g[i]!
    rgb[o + 2] = b[i]!
  }
  return rgb
}

/** Convert three planar uint8 RGB buffers into Rec.601 uint8 luminance for NiiVue fallback. */
export function rgbPlanesToLuminance(
  r: Uint8Array,
  g: Uint8Array,
  b: Uint8Array,
): Uint8Array {
  const count = r.byteLength
  if (g.byteLength !== count || b.byteLength !== count) {
    throw new Error(
      `RGB plane lengths disagree (${r.byteLength}, ${g.byteLength}, ${b.byteLength})`,
    )
  }
  const gray = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    gray[i] = (77 * r[i]! + 150 * g[i]! + 29 * b[i]!) >> 8
  }
  return gray
}
