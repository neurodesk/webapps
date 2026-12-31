/**
 * Mixed NIfTI/DICOM input for Neurodesk apps, on top of `@niivue/dcm2niix`.
 *
 * `@niivue/dcm2niix` converts and pairs dcm2niix's outputs; this module adds what
 * it leaves to applications: NIfTI passed through beside DICOM, sidecars and
 * gradients supplied with those volumes, output names without the input folder,
 * and the empty-output error.
 */

import type { ConvertOptions, InputFiles } from '@niivue/dcm2niix'

// Drop handlers call this before their first await, while the DataTransferItemList is still
// valid, so it cannot wait for a lazy import: it is the shared walker, not dcm2niix's.
export { filesFromDataTransferItems as traverseDataTransferItems } from '@neurodesk/webapp-components/file-io/detect-files'

// The converter loads with the first conversion, so it stays out of every app's entry chunk.
const loadDcm2niix = () => import('@niivue/dcm2niix')

// dcm2niix's default name starts with the input folder (%f), which can hold a patient name;
// downloads derive from these names. Callers' own `-f` comes later and wins.
const NAMING = ['-f', '%p_%t_%s']
// Upstream has no default deadline; a stalled WASM fetch would hold its worker forever.
const TIMEOUT_MS = 120_000

// WebAssembly trap messages emitted by the bundled dcm2niix binary (for example on
// lossless JPEG 2000 YBR_RCT colour images). Map these to an actionable explanation.
const WASM_TRAP_RE = /(?:function signature mismatch|memory access out of bounds|table index is out of bounds|indirect call to null|integer divide by zero|integer overflow|invalid conversion to integer|\bunreachable\b|\bRuntimeError\b)/i

/** Map raw WebAssembly trap errors from dcm2niix to a readable message. */
export function formatDcm2niixError(error: unknown): Error {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return error
    if (WASM_TRAP_RE.test(error.message)) {
      return new Error(
        'dcm2niix could not decode this DICOM file in the browser (unsupported compressed format or decoder error). Convert it to uncompressed DICOM or NIfTI locally first.',
        { cause: error },
      )
    }
    return error
  }
  const text = String(error ?? '')
  if (WASM_TRAP_RE.test(text)) {
    return new Error(
      'dcm2niix could not decode this DICOM file in the browser (unsupported compressed format or decoder error). Convert it to uncompressed DICOM or NIfTI locally first.',
    )
  }
  return new Error(text || 'dcm2niix conversion failed.')
}

// dcm2niix copies ISO 2022 escape bytes (such as ESC 0x1B in Japanese/Korean patient names)
// unescaped into JSON sidecar strings. Escape control characters below 0x20 inside string
// literals so JSON.parse succeeds without altering valid JSON.
export function sanitizeJsonControlChars(text: string): string {
  let out = ''
  let chunkStart = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (!inString) {
      if (code === 0x22) inString = true
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (code === 0x5c) {
      escaped = true
      continue
    }
    if (code === 0x22) {
      inString = false
      continue
    }
    if (code < 0x20) {
      out += text.slice(chunkStart, i) + `\\u${code.toString(16).padStart(4, '0')}`
      chunkStart = i + 1
    }
  }
  return chunkStart === 0 ? text : out + text.slice(chunkStart)
}

/** Parse a dcm2niix JSON sidecar string, escaping unescaped control characters inside strings. */
export function parseSidecarJsonText(text: string): unknown {
  return JSON.parse(sanitizeJsonControlChars(text))
}

const WARNING_LINE_RE = /interslice distance varies|slices not equidistant|unable to rotate 3d volume|missing\s+(?:\d+\s+)?(?:slice|dicom\s+image|image)|file not large enough to store image data|unable to equalize|slice\s+(?:thickness|spacing)\s+varies|unequal\s+slice/i

/** Extract unique warning lines (such as missing/unequal slice spacing) from dcm2niix console output. */
export function extractDcm2niixWarnings(logLines: readonly string[]): string[] {
  const seen = new Set<string>()
  const warnings: string[] = []
  for (const raw of logLines) {
    const line = String(raw ?? '').trim()
    if (!line || !WARNING_LINE_RE.test(line) || seen.has(line)) continue
    seen.add(line)
    warnings.push(line)
  }
  return warnings
}

/** Whether a dcm2niix output filename is an equidistant-resampled companion (`_Eq`, `_Eq_1`). */
export function isEquidistantResampleName(name: string): boolean {
  return /_Eq(?:_\d+)?\.nii(?:\.gz)?$/i.test(name)
}

const TS_EXPLICIT_BIG_ENDIAN = '1.2.840.10008.1.2.2'
const META_PROBE_BYTES = 4096
const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'])

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    const code = bytes[start + i]
    if (code === 0) break
    out += String.fromCharCode(code)
  }
  return out.trim()
}

function readMetaTransferSyntax(bytes: Uint8Array): { transferSyntax: string; datasetStart: number } | null {
  const hasPreamble = bytes.length >= 132
    && bytes[128] === 0x44 && bytes[129] === 0x49 && bytes[130] === 0x43 && bytes[131] === 0x4d
  const start = hasPreamble ? 132 : (bytes.length >= 8 && bytes[0] === 0x02 && bytes[1] === 0x00 ? 0 : -1)
  if (start < 0) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = start
  let transferSyntax = ''
  let metaEnd = -1
  while (pos + 8 <= bytes.length) {
    const group = view.getUint16(pos, true)
    const elem = view.getUint16(pos + 2, true)
    if (group !== 0x0002) break
    const vr = String.fromCharCode(bytes[pos + 4], bytes[pos + 5])
    let len: number
    let valStart: number
    if (LONG_VRS.has(vr)) {
      if (pos + 12 > bytes.length) break
      len = view.getUint32(pos + 8, true)
      valStart = pos + 12
    } else {
      len = view.getUint16(pos + 6, true)
      valStart = pos + 8
    }
    if (len === 0xffffffff || valStart + len > bytes.length) break
    if (elem === 0x0000 && len === 4) {
      metaEnd = valStart + len + view.getUint32(valStart, true)
    } else if (elem === 0x0010) {
      transferSyntax = readAscii(bytes, valStart, len)
    }
    pos = valStart + len
  }
  if (!transferSyntax) return null
  const datasetStart = metaEnd >= pos && metaEnd <= bytes.length ? metaEnd : pos
  return { transferSyntax, datasetStart }
}

/**
 * Bundled dcm2niix WASM reads Explicit VR Big Endian (`1.2.840.10008.1.2.2`) 8-bit `OW`
 * pixel payloads without swapping 16-bit word byte order, swapping every adjacent pixel pair.
 * Normalize only that exact combination to `OB` with byte-swapped pairs on a cloned buffer.
 */
export function normalizeBigEndian8BitOwBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const meta = readMetaTransferSyntax(bytes)
  if (!meta || meta.transferSyntax !== TS_EXPLICIT_BIG_ENDIAN) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = meta.datasetStart
  let bitsAllocated = 0
  let seqDepth = 0
  while (pos + 8 <= bytes.length) {
    const group = view.getUint16(pos, false)
    const elem = view.getUint16(pos + 2, false)
    if (group === 0xfffe) {
      const itemLen = view.getUint32(pos + 4, false)
      if (elem === 0xe0dd) {
        if (seqDepth > 0) seqDepth -= 1
        pos += 8
        continue
      }
      if (elem === 0xe00d) {
        pos += 8
        continue
      }
      if (elem === 0xe000) {
        if (itemLen !== 0xffffffff && pos + 8 + itemLen <= bytes.length) {
          pos += 8 + itemLen
        } else {
          pos += 8
        }
        continue
      }
      return null
    }
    const vr = String.fromCharCode(bytes[pos + 4], bytes[pos + 5])
    let len: number
    let valStart: number
    if (LONG_VRS.has(vr)) {
      if (pos + 12 > bytes.length) return null
      len = view.getUint32(pos + 8, false)
      valStart = pos + 12
    } else {
      len = view.getUint16(pos + 6, false)
      valStart = pos + 8
    }
    if (vr === 'SQ') {
      if (len === 0xffffffff) {
        seqDepth += 1
        pos = valStart
      } else {
        if (valStart + len > bytes.length) return null
        pos = valStart + len
      }
      continue
    }
    if (len === 0xffffffff) {
      if (seqDepth === 0 && group === 0x7fe0 && elem === 0x0010) return null
      seqDepth += 1
      pos = valStart
      continue
    }
    if (valStart + len > bytes.length) return null
    if (seqDepth === 0) {
      if (group === 0x0028 && elem === 0x0100 && len === 2) {
        bitsAllocated = view.getUint16(valStart, false)
      } else if (group === 0x7fe0 && elem === 0x0010) {
        if (vr !== 'OW' || bitsAllocated !== 8 || len === 0) return null
        const out = new Uint8Array(bytes.byteLength)
        out.set(bytes)
        out[pos + 4] = 0x4f // 'O'
        out[pos + 5] = 0x42 // 'B'
        for (let i = valStart; i + 1 < valStart + len; i += 2) {
          const tmp = out[i]
          out[i] = out[i + 1]
          out[i + 1] = tmp
        }
        return out
      }
    }
    pos = valStart + len
  }
  return null
}

async function normalizeBigEndian8BitOwFile(file: File, signal?: AbortSignal): Promise<File> {
  signal?.throwIfAborted()
  if (file.size < 140) return file
  const probe = new Uint8Array(await file.slice(0, META_PROBE_BYTES).arrayBuffer())
  signal?.throwIfAborted()
  const meta = readMetaTransferSyntax(probe)
  if (!meta || meta.transferSyntax !== TS_EXPLICIT_BIG_ENDIAN) return file
  const full = new Uint8Array(await file.arrayBuffer())
  signal?.throwIfAborted()
  const normalized = normalizeBigEndian8BitOwBytes(full)
  if (!normalized) return file
  const copy = new File([normalized], file.name, { type: file.type, lastModified: file.lastModified })
  const relPath = (file as File & { _webkitRelativePath?: string })._webkitRelativePath
  if (relPath !== undefined) (copy as File & { _webkitRelativePath?: string })._webkitRelativePath = relPath
  if (file.webkitRelativePath) {
    Object.defineProperty(copy, 'webkitRelativePath', { value: file.webkitRelativePath, configurable: true })
  }
  return copy
}

export async function normalizeBigEndian8BitOwFiles(files: InputFiles, signal?: AbortSignal): Promise<File[]> {
  const list = Array.from(files)
  signal?.throwIfAborted()
  return Promise.all(list.map((file) => normalizeBigEndian8BitOwFile(file, signal)))
}

type RunDcm2niix = Awaited<ReturnType<typeof loadDcm2niix>>['runDcm2niix']

/** `runDcm2niix` from @niivue/dcm2niix, naming outputs without the input folder, with a deadline. */
export const runDcm2niix: RunDcm2niix = async (files, options = {}) => {
  try {
    // A live FileList empties when its input is reset, so copy it before the first await.
    const list = files && Array.from(files)
    const { runDcm2niix: convertFiles } = await loadDcm2niix()
    if (!list) return await convertFiles(files, withDefaults(options))
    const normalized = list.some((file) => file.size >= 140)
      ? await normalizeBigEndian8BitOwFiles(list, options.signal)
      : list
    return await convertFiles(normalized, withDefaults(options))
  } catch (error) {
    throw formatDcm2niixError(error)
  }
}

function withDefaults<T extends ConvertOptions>({ timeoutMs = TIMEOUT_MS, args = [], ...options }: T) {
  return { ...options, timeoutMs, args: [...NAMING, ...args] }
}

export interface ReadImageFilesOptions {
  signal?: AbortSignal
  /** Maximum conversion time. Large scanner exports can opt into a longer run. */
  timeoutMs?: number
  /** Files that skip dcm2niix. Default: NIfTI. */
  directVolume?: RegExp
  /** Called with each dcm2niix console line. */
  onLog?: (text: string, stream: 'stdout' | 'stderr') => void
  /** Called with deduplicated dcm2niix warning lines (e.g. missing/unequal slices) when present. */
  onWarnings?: (warnings: string[]) => void
}

export interface ReadSeriesOptions extends ReadImageFilesOptions {
  /**
   * `false` (the default) passes `-ba n`: converted sidecars keep identifying fields
   * (patient name, birth date, acquisition time). Keep them in memory; never persist
   * them. Pass `true` for sidecars a user can save.
   */
  anonymizeSidecar?: boolean
}

/** One image and its parsed BIDS sidecar (`null` when absent or unparsable). */
export interface ImageSeries {
  image: File
  sidecar: Record<string, unknown> | null
}

/** One image with its FSL gradient files and parsed sidecar; each is `null` when absent. */
export interface DiffusionSeries extends ImageSeries {
  bval: File | null
  bvec: File | null
}

/** Keep direct volumes and convert all other files together, including extensionless DICOM. */
export async function readImageFiles(
  files: FileList | File[],
  { niftiOnly = true, ...options }: ReadImageFilesOptions & { niftiOnly?: boolean } = {},
): Promise<File[]> {
  const { direct, dicom } = splitInputs(files, options.directVolume)
  if (!dicom.length) return direct
  const { series, files: outputs } = await convertDicom(dicom, { anonymizeSidecar: true, ...options })
  return [...direct, ...(niftiOnly ? series.map((entry) => entry.image) : outputs)]
}

/** Like {@link readImageFiles}, but pairs each image with its BIDS sidecar. */
export async function readImageSeries(
  files: FileList | File[],
  options: ReadSeriesOptions = {},
): Promise<ImageSeries[]> {
  return (await readDiffusionSeries(files, options)).map(({ image, sidecar }) => ({ image, sidecar }))
}

/**
 * Like {@link readImageSeries}, but also pairs each image with its `.bval` and `.bvec`:
 * those dcm2niix writes, or those of the same stem supplied with a direct volume. When the
 * selection holds one image, each sole gradient file pairs whatever its name (FSL
 * `data.nii.gz` with `bvals`, `bvecs`); with several, an unmatched gradient file stays unpaired.
 */
export async function readDiffusionSeries(
  files: FileList | File[],
  options: ReadSeriesOptions = {},
): Promise<DiffusionSeries[]> {
  const list = Array.from(files)
  const { direct, sidecars, dicom } = splitInputs(list, options.directVolume)
  const converted = dicom.length ? (await convertDicom(dicom, options)).series : []
  const jsons = byStem(sidecars)
  const series = [
    ...await Promise.all(direct.map(async (image) => {
      const sidecar = jsons.get(stem(image.name))
      return { image, sidecar: sidecar ? asObject(await parseJson(sidecar)) : null, bval: null, bvec: null }
    })),
    ...await Promise.all(converted.map(async (entry) => ({
      image: entry.image,
      sidecar: entry.json !== undefined
        ? asObject(entry.json)
        : entry.sidecar
          ? asObject(await parseJson(entry.sidecar))
          : null,
      bval: entry.bval ?? null,
      bvec: entry.bvec ?? null,
    }))),
  ]
  const bvals = byStem(list.filter((file) => BVAL_FILE.test(file.name)))
  const bvecs = byStem(list.filter((file) => BVEC_FILE.test(file.name)))
  const sole = (files: Map<string, File>) => series.length === 1 && files.size === 1 ? [...files.values()][0] : null
  return series.map((entry) => ({
    ...entry,
    bval: entry.bval ?? bvals.get(stem(entry.image.name)) ?? sole(bvals),
    bvec: entry.bvec ?? bvecs.get(stem(entry.image.name)) ?? sole(bvecs),
  }))
}

// Partial output is accepted, as dcm2niix's own exit codes allow (e.g. someOkSomeBad):
// only a conversion that yields no image is an error.
async function convertDicom(
  files: File[],
  { signal, timeoutMs, anonymizeSidecar = false, onLog, onWarnings }: ReadSeriesOptions,
) {
  let result
  try {
    const normalized = files.some((file) => file.size >= 140)
      ? await normalizeBigEndian8BitOwFiles(files, signal)
      : files
    const { convert } = await loadDcm2niix()
    result = await convert(normalized, withDefaults({ signal, timeoutMs, onLog, args: anonymizeSidecar ? [] : ['-ba', 'n'] }))
  } catch (error) {
    throw formatDcm2niixError(error)
  }
  const warnings = extractDcm2niixWarnings(result.log)
  if (warnings.length) onWarnings?.(warnings)
  if (!result.series.length) {
    const detail = result.log.at(-1)
    throw new Error(`No images produced. Choose NIfTI files or a complete DICOM series.${detail ? ` (dcm2niix: ${detail})` : ''}`)
  }
  return result
}

// FSL gradient files: dwi.bval and dwi.bvec as dcm2niix writes them, or FSL's bvals and bvecs.
const BVAL_FILE = /(^|\.)bvals?$/i
const BVEC_FILE = /(^|\.)bvecs?$/i

function splitInputs(files: FileList | File[], directVolume = /\.nii(\.gz)?$/i) {
  const direct: File[] = []
  const sidecars: File[] = []
  const dicom: File[] = []
  for (const file of Array.from(files)) {
    if (directVolume.test(file.name)) direct.push(file)
    else if (/\.json$/i.test(file.name)) sidecars.push(file)
    else if (!BVAL_FILE.test(file.name) && !BVEC_FILE.test(file.name)) dicom.push(file)
  }
  return { direct, sidecars, dicom }
}

function stem(name: string): string {
  return name.replace(/\.(nii\.gz|[^.]*)$/i, '')
}

function byStem(files: File[]): Map<string, File> {
  return new Map(files.map((file) => [stem(file.name), file]))
}

async function parseJson(file: File): Promise<unknown> {
  try {
    return parseSidecarJsonText(await file.text())
  } catch {
    return null
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
