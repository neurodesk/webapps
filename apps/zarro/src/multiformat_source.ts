import type { AsyncReadable, RangeQuery } from 'zarrita'
import { isEmVolumeName } from './em_support.ts'

export type RemoteUrlKind = 'em-file' | 'precomputed' | 'slide' | 'zarr-like'

export type MultiscaleVolumeFormat = 'ome-zarr' | 'n5' | 'precomputed'

export interface WrappedMultiscaleStore {
  store: AsyncReadable
  format: MultiscaleVolumeFormat
  v3Group?: boolean
}

const SLIDE_FILE_PATTERN =
  /\.(?:svs|tiff?|ome\.tiff?|scn|bif|ndpi|vms|vmu|mrxs|dzi|fits?|fts)(?:\.(?:fz|gz))?$/i

const DICOMWEB_SERIES_PATTERN = /\/studies\/[^/]+\/series\/[^/]+(?:\/|$)/i

const IIIF_PATH_PATTERN =
  /\/info\.json$|\/manifest(?:\.json)?$|\/iiif(?:\/|$)/i

const IIIF_HOST_PATTERN = /(?:^|\.)iiif\./i

function stripQueryAndHash(rawUrl: string): string {
  return (rawUrl.split('#', 1)[0] ?? rawUrl).split('?', 1)[0] ?? rawUrl
}

export function isPrecomputedUrl(rawUrl: string): boolean {
  return /^precomputed:\/\//i.test(rawUrl.trim())
}

export function stripPrecomputedPrefix(rawUrl: string): string {
  return rawUrl.trim().replace(/^precomputed:\/\//i, '')
}

/**
 * Classify a remote URL into an EM volume file, Neuroglancer Precomputed
 * volume, 2D/pyramidal slide format (OpenSlide TIFF/SVS, DICOM-WSI manifest,
 * DICOMweb, Deep Zoom, IIIF, FITS), or a multiscale Zarr/N5 store.
 */
export function classifyRemoteUrl(rawUrl: string): RemoteUrlKind {
  const trimmed = rawUrl.trim()
  if (!trimmed) return 'zarr-like'
  if (isPrecomputedUrl(trimmed)) return 'precomputed'
  if (isEmVolumeName(trimmed)) return 'em-file'

  const clean = stripQueryAndHash(trimmed)
  if (SLIDE_FILE_PATTERN.test(clean)) return 'slide'
  if (DICOMWEB_SERIES_PATTERN.test(clean)) return 'slide'
  if (IIIF_PATH_PATTERN.test(clean)) return 'slide'

  try {
    const parsed = new URL(trimmed)
    if (IIIF_HOST_PATTERN.test(parsed.hostname)) return 'slide'
    if (
      /\.json$/i.test(parsed.pathname) &&
      !/(?:^|\/)(?:zarr|attributes)\.json$/i.test(parsed.pathname)
    ) {
      return 'slide'
    }
  } catch {
    // Non-URL input falls through to Zarr validation.
  }
  return 'zarr-like'
}

export function isSlideFileName(name: string): boolean {
  const clean = stripQueryAndHash(name).trim()
  return (
    SLIDE_FILE_PATTERN.test(clean) ||
    /\.dcm$/i.test(clean) ||
    /\.json$/i.test(clean)
  )
}

function decodeJson(bytes: Uint8Array | undefined): Record<string, unknown> | null {
  if (!bytes || bytes.byteLength === 0) return null
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

interface ReadableStoreLike {
  get(
    key: `/${string}`,
    opts?: { signal?: AbortSignal },
  ): Promise<Uint8Array | undefined>
  getRange?(
    key: `/${string}`,
    range: RangeQuery,
    opts?: { signal?: AbortSignal },
  ): Promise<Uint8Array | undefined>
}

async function tryGet(
  store: ReadableStoreLike,
  key: `/${string}`,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  try {
    return await store.get(key, signal ? { signal } : undefined)
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

/**
 * Adapt a base Zarrita store when the root is Neuroglancer Precomputed (`info`
 * or `precomputed://` prefix) or N5 (`attributes.json`), leaving OME-Zarr
 * stores untouched. Both adapters expose a standard Zarr v2 AsyncReadable so
 * the rest of Zarro's streaming, NVSlide, cinematic 3D, and NIfTI export
 * pipeline works unchanged.
 */
export async function wrapMultiscaleStore(
  baseStore: AsyncReadable,
  options: {
    forcePrecomputed?: boolean
    signal?: AbortSignal
  } = {},
): Promise<WrappedMultiscaleStore> {
  const signal = options.signal
  if (options.forcePrecomputed) {
    const { precomputedStore } = await import('@niivue/nv-ext-tile/zarr')
    return {
      store: precomputedStore(
        baseStore as unknown as Parameters<typeof precomputedStore>[0],
      ) as unknown as AsyncReadable,
      format: 'precomputed',
    }
  }

  // Check standard OME-Zarr v3 then v2 sequentially so a valid OME-Zarr store
  // incurs zero extra HTTP requests (the hit stays in the caller's byte cache).
  const v3Root = await tryGet(baseStore, '/zarr.json', signal)
  if (v3Root) {
    // Some servers return an HTML page for missing metadata. Only skip
    // v2 discovery when the response identifies a real v3 group.
    const metadata = decodeJson(v3Root)
    const v3Group = metadata?.zarr_format === 3 && metadata.node_type === 'group'
    return { store: baseStore, format: 'ome-zarr', v3Group }
  }
  const v2Attrs = await tryGet(baseStore, '/.zattrs', signal)
  if (v2Attrs) {
    return { store: baseStore, format: 'ome-zarr' }
  }

  // Probe N5 (`attributes.json`) and Neuroglancer Precomputed (`info`).
  const n5Bytes = await tryGet(baseStore, '/attributes.json', signal)
  const n5Meta = decodeJson(n5Bytes)
  if (
    n5Meta &&
    (Array.isArray(n5Meta.scales) ||
      Array.isArray(n5Meta.downsamplingFactors) ||
      typeof n5Meta.n5 === 'string')
  ) {
    const { n5Store } = await import('@niivue/nv-ext-tile/zarr')
    return {
      store: n5Store(
        baseStore as unknown as Parameters<typeof n5Store>[0],
      ) as unknown as AsyncReadable,
      format: 'n5',
    }
  }

  const precomputedBytes = await tryGet(baseStore, '/info', signal)
  const precomputedMeta = decodeJson(precomputedBytes)
  if (precomputedMeta && Array.isArray(precomputedMeta.scales)) {
    const { precomputedStore } = await import('@niivue/nv-ext-tile/zarr')
    return {
      store: precomputedStore(
        baseStore as unknown as Parameters<typeof precomputedStore>[0],
      ) as unknown as AsyncReadable,
      format: 'precomputed',
    }
  }

  return { store: baseStore, format: 'ome-zarr' }
}
