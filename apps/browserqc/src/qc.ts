/** Column-keyed numeric values in niimath's `--qc` JSON report. */
export type QcMetrics = Record<string, number>

/** niimath's JSON report, with BrowserQC's optional BIDS sidecar. */
export type QcReport = Record<string, unknown> & { provenance: Record<string, unknown> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readQcReport(blob: Blob): Promise<QcReport> {
  const report: unknown = JSON.parse(await blob.text())
  if (!isRecord(report) || !isRecord(report.provenance)) {
    throw new Error('QC output must contain a report object and provenance.')
  }
  return { ...report, provenance: report.provenance }
}

/** Bind a sidecar only to its current image, never a previous one. */
export function bindSidecar(dropMeta: unknown, staged: unknown, files: readonly Pick<File, 'name'>[]): { bind: unknown; staged: unknown } {
  const hasImage = files.some((file) => !file.name.toLowerCase().endsWith('.json'))
  return hasImage ? { bind: dropMeta ?? staged ?? null, staged: null } : { bind: null, staged: dropMeta }
}

// --- Display spec ---
type Better = 'low' | 'high' | null
type MetricSpec = { key: string; label: string; desc: string; better: Better }

// Headline quality IQMs (order = display order).
const QUALITY: MetricSpec[] = [
  { key: 'cjv', label: 'CJV', desc: 'Coefficient of joint variation (noise + INU)', better: 'low' },
  { key: 'cnr', label: 'CNR', desc: 'Contrast-to-noise (GM vs WM over tissue + air noise)', better: 'high' },
  { key: 'snrd_total', label: 'SNRd', desc: 'Dietrich SNR, mean over tissues (air MAD)', better: 'high' },
  { key: 'fber', label: 'FBER', desc: 'Foreground-background energy ratio', better: 'high' },
  { key: 'snr_total', label: 'SNR', desc: 'Signal-to-noise, mean over tissues', better: 'high' },
  { key: 'wm2max', label: 'WM2MAX', desc: 'White-matter median ÷ P99.95 intensity', better: null },
  { key: 'efc_brain', label: 'EFC', desc: 'Entropy focus criterion (ghosting / blur)', better: 'low' },
]

const TISSUES: { key: string; label: string; compositionLabel?: string; desc: string }[] = [
  { key: 'gm', label: 'GM', desc: 'Grey matter fraction inside the brain mask' },
  { key: 'wm', label: 'WM', desc: 'White matter fraction inside the brain mask' },
  {
    key: 'csf',
    label: 'CSF',
    compositionLabel: 'CSF*',
    desc: 'Remainder of the brain mask outside GM and WM (sulcal CSF, ventricles, meninges); csf.nii exports ventricles only.',
  },
]

export interface NiftiHeaderSummary {
  dims: ArrayLike<number>
  datatype: number
}

/** Parse dims and datatype from an uncompressed NIfTI-1 (348) or NIfTI-2 (540) header. */
export function parseScalar3dNiftiHeaderBytes(bytes: Uint8Array): NiftiHeaderSummary | null {
  if (bytes.byteLength < 348) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const leSize = view.getInt32(0, true)
  const beSize = view.getInt32(0, false)
  if (leSize === 348 || beSize === 348) {
    const le = leSize === 348
    const dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, le))
    return { dims, datatype: view.getInt16(70, le) }
  }
  if ((leSize === 540 || beSize === 540) && bytes.byteLength >= 540) {
    const le = leSize === 540
    const dims = Array.from({ length: 8 }, (_, i) => Number(view.getBigInt64(16 + i * 8, le)))
    return { dims, datatype: view.getInt16(12, le) }
  }
  return null
}

/** Read the NIfTI-1 or NIfTI-2 header (plain or gzipped) without decoding the whole file. */
export async function readScalar3dNiftiHeader(file: Blob): Promise<NiftiHeaderSummary | null> {
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer())
  if (head.byteLength < 2) return null
  if (head[0] !== 0x1f || head[1] !== 0x8b) {
    return parseScalar3dNiftiHeaderBytes(head)
  }
  const stream = file.stream().pipeThrough(new DecompressionStream('gzip'))
  const reader = stream.getReader()
  const collected = new Uint8Array(544)
  let offset = 0
  try {
    while (offset < 544) {
      const { value, done } = await reader.read()
      if (done || !value) break
      const take = Math.min(value.byteLength, 544 - offset)
      collected.set(value.subarray(0, take), offset)
      offset += take
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return parseScalar3dNiftiHeaderBytes(collected.subarray(0, offset))
}

/** Reject 4D (frames > 1), non-3D, or RGB/complex NIfTI inputs before segmentation. */
export function validateScalar3dNiftiHeader(header: NiftiHeaderSummary): string | null {
  const rank = Math.max(1, Math.min(7, Number(header.dims[0]) || 0))
  let frames = 1
  for (let axis = 4; axis <= rank; axis++) {
    frames *= Math.max(1, Number(header.dims[axis]) || 1)
  }
  if (frames > 1) {
    return `This image has ${frames} volumes. Choose one 3D T1-weighted image.`
  }
  const spatialCount = Math.min(rank, 3)
  const spatial: number[] = []
  for (let axis = 1; axis <= spatialCount; axis++) spatial.push(Number(header.dims[axis]) || 0)
  const dimensionality = spatial.length === 3 && spatial[2] === 1 ? 2 : spatial.length
  if (dimensionality !== 3) {
    return `This image is ${spatial.slice(0, dimensionality).join(' × ')}, not a 3D volume. Choose one 3D T1-weighted image.`
  }
  if (header.datatype === 128 || header.datatype === 2304 || header.datatype === 32 || header.datatype === 1792) {
    return `This image is not a scalar 3D volume (datatype ${header.datatype}). Choose one 3D T1-weighted image.`
  }
  return null
}

// 3 significant figures, trailing zeros trimmed; nan/inf → em dash.
function num(v: number): string {
  if (!Number.isFinite(v)) return '—'
  return Number(v.toPrecision(3)).toString()
}
function pct(v: number): string {
  return Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—'
}
function cm3(mm3: number): string {
  return Number.isFinite(mm3) ? `${(mm3 / 1000).toFixed(1)} cm³` : '—'
}
function hint(b: Better): string {
  if (b === 'low') return '<span class="qc-hint" title="lower is better">↓</span>'
  if (b === 'high') return '<span class="qc-hint" title="higher is better">↑</span>'
  return ''
}
const esc = (s: string): string => s.replace(/"/g, '&quot;')

/**
 * Render the QC panel body. `metrics === null` renders the empty state (no QC yet).
 * All values are numbers we produced, so innerHTML is safe.
 */
export function renderQc(body: HTMLElement, metrics: QcMetrics | null): void {
  if (!metrics) {
    body.innerHTML = `<p class="qc-empty">Metrics appear here after processing finishes.</p>`
    return
  }

  const snrDetail = TISSUES.map((t) => `${t.label} ${num(metrics[`snr_${t.key}`])}`).join(' · ')
  const quality = QUALITY.map((m) => {
    const title = m.key === 'snr_total' ? `${m.desc} — ${snrDetail}` : m.desc
    const value = metrics[m.key] ?? NaN
    return `<div class="qc-row" title="${esc(title)}">
      <span class="qc-k">${m.label}${hint(m.better)}</span>
      <span class="qc-v">${num(value)}</span>
    </div>`
  }).join('')

  // Tissue composition: ICV fraction bar + absolute volume.
  const tissues = TISSUES.map((t) => {
    const frac = metrics[`icvs_${t.key}`]
    const w = Number.isFinite(frac) ? Math.max(0, Math.min(100, frac * 100)) : 0
    return `<div class="qc-tissue" title="${esc(t.desc)}">
      <span class="qc-tlabel">${t.compositionLabel ?? t.label}</span>
      <div class="qc-bar"><div class="qc-fill qc-fill-${t.key}" style="width:${w}%"></div></div>
      <span class="qc-tval">${pct(frac)} · ${cm3(metrics[`vol_${t.key}_mm3`])}</span>
    </div>`
  }).join('')

  body.innerHTML = `
    <div class="qc-group">${quality}</div>
    <h4 class="qc-subtitle">Tissue composition <span class="qc-subnote">(% intracranial)</span></h4>
    <div class="qc-group">${tissues}</div>
    <p class="qc-note">*CSF is the brain-mask remainder outside GM and WM; csf.nii exports ventricles only.</p>
    <p class="qc-note">MRIQC-style estimates, not MRIQC normative values.</p>`
}
