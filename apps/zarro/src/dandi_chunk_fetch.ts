import { dandiMetadataUrl } from './dandi_archive.ts'

/**
 * S3 serves this public archive over HTTP/1.1. When six requests are already
 * waiting for headers, use the same bucket's regional endpoints for overflow.
 * Keep the original URL for cache keys, metadata, ranges and fallback.
 */
export function dandiChunkFetch(
  roots: readonly string[],
  send: typeof fetch = fetch,
): typeof fetch | undefined {
  if (!roots.length || !roots.every(root => dandiMetadataUrl(root))) return undefined
  const prefixes = new Set(roots.map(root => root.replace(/\/$/, '')))
  const hosts = [
    'dandiarchive.s3.us-east-2.amazonaws.com',
    'dandiarchive.s3.dualstack.us-east-2.amazonaws.com',
  ]
  let waitingForHeaders = 0
  let next = 0
  return async (input, init) => {
    if (!(input instanceof Request)) return send(input, init)
    const request = new Request(input, init)
    if (
      request.method !== 'GET' || request.credentials === 'include' || request.integrity ||
      request.mode !== 'cors' || request.redirect === 'manual' || [...request.headers].length
    ) return send(request)
    const chunk = request.url.match(/^(https:\/\/[^/]+\/zarr\/[^/]+)\/(?:[\w-]+\/)*\d+(?:[./]\d+)*$/)
    if (!chunk || !prefixes.has(chunk[1])) return send(request)
    request.signal.throwIfAborted()
    if (waitingForHeaders < 6 || !hosts.length) {
      waitingForHeaders++
      try {
        return await send(request)
      } finally {
        waitingForHeaders--
      }
    }
    const url = new URL(request.url)
    const host = hosts[next++ % hosts.length]
    url.hostname = host
    // A firewall can silently drop a regional connection. Bound the wait
    // for headers only, so slow bodies still have time to finish.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4000)
    try {
      const response = await send(new Request(url, {
        cache: request.cache,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([controller.signal, request.signal]),
      }))
      // Sparse chunks really can be missing. Respect server throttling.
      if (response.ok || response.status === 404 || response.status === 429 || response.status === 503) {
        return response
      }
      await response.body?.cancel().catch(() => {})
    } catch {
      request.signal.throwIfAborted()
    } finally {
      clearTimeout(timer)
    }
    // Some networks only allow the canonical host. Stop using the failed
    // endpoint for this source and retry the same key on the original URL.
    const index = hosts.indexOf(host)
    if (index >= 0) hosts.splice(index, 1)
    return send(request)
  }
}
