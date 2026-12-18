import { decodeCompactShareState } from './compact_share_state.ts'
import { dandiMetadataUrl } from './dandi_archive.ts'
import { parseStainLayers } from './stain_layers.ts'

export async function readInitialShare(search: string) {
  const outer = new URLSearchParams(search)
  const params = await decodeCompactShareState(outer.get('state')) ?? outer
  if (params !== outer) {
    // Explicit overrides replace compact values, including repeated store URLs.
    for (const key of new Set(outer.keys())) {
      if (key === 'state') continue
      params.delete(key)
      for (const value of outer.getAll(key)) params.append(key, value)
    }
  }
  const layers = parseStainLayers(params.get('layers'))
  const requestedLayer = params.get('activeLayer')
  const active = layers.find(({ id }) => id === requestedLayer) ?? layers[0]
  const storeUrls = params.getAll('url').filter(Boolean)
  return { params, layers, active, storeUrls }
}

export type InitialShare = Awaited<ReturnType<typeof readInitialShare>>

interface MetadataRead {
  controller: AbortController
  response: Promise<Response | null>
}

// Bound speculative work even when a compressed link names many stores.
// Additional stores open normally once the viewer is ready.
const MAX_EARLY_READS = 12

/** One-shot public metadata reads while the viewer bundle and WebGL initialise. */
export class StartupMetadata {
  private readonly reads = new Map<string, MetadataRead>()

  start({ active, params, storeUrls }: InitialShare): void {
    if ((active?.source ?? params.get('source')) !== 'dandi') return
    for (const root of active?.storeUrls ?? storeUrls) {
      if (this.reads.size >= MAX_EARLY_READS) break
      const url = dandiMetadataUrl(root)
      if (!url || this.reads.has(url)) continue
      const controller = new AbortController()
      const response = fetch(url, {
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      }).catch(() => null)
      this.reads.set(url, { controller, response })
    }
  }

  // Supply the first attempt to the normal retry, telemetry and Zarrita path.
  // A failed speculative request or a retry uses a fresh browser fetch.
  readonly fetch: typeof fetch = async (input, init) => {
    if (!(input instanceof Request)) return fetch(input, init)
    const read = this.reads.get(input.url)
    if (!read) return fetch(input, init)
    const request = new Request(input, init)
    if (request.method !== 'GET' || [...request.headers].length) return fetch(request)
    this.reads.delete(input.url)
    const { signal } = request
    const { controller } = read
    // A response's body may still be streaming after the headers arrive.
    const abort = () => controller.abort(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    const response = await read.response
    if (!response) signal.removeEventListener('abort', abort)
    signal.throwIfAborted()
    return response ?? fetch(request)
  }

  dispose(): void {
    for (const { controller } of this.reads.values()) controller.abort()
    this.reads.clear()
  }
}
