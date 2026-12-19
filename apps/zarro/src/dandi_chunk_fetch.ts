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
  if (!roots.length || !roots.every(root => dandiMetadataUrl(root)) ||
      typeof AbortSignal.any !== 'function') return undefined
  const prefixes = new Set(roots.map(root => root.replace(/\/$/, '')))
  const hosts = [
    'dandiarchive.s3.us-east-2.amazonaws.com',
    'dandiarchive.s3.dualstack.us-east-2.amazonaws.com',
  ].map(host => ({ host, retryAt: 0 }))
  let waitingForHeaders = 0
  const canonical = async (request: Request) => {
    request.signal.throwIfAborted()
    waitingForHeaders++
    try {
      return await send(request)
    } finally {
      waitingForHeaders--
    }
  }
  return async (input, init) => {
    if (!(input instanceof Request) || input.method !== 'GET') return send(input, init)
    const request = new Request(input, init)
    if (
      request.method !== 'GET' || request.credentials === 'include' || request.integrity ||
      request.mode !== 'cors' || request.redirect === 'manual' || [...request.headers].length
    ) return send(request)
    const chunk = request.url.match(/^(https:\/\/[^/]+\/zarr\/[^/]+)\/(?:[\w-]+\/)*\d+(?:[./]\d+)*$/)
    if (!chunk || !prefixes.has(chunk[1])) return send(request)
    request.signal.throwIfAborted()
    if (waitingForHeaders < 6) return canonical(request)
    const url = new URL(request.url)
    // Prefer the same alternate for a given object across visits. Keep a
    // failed endpoint out of rotation during this burst, then allow recovery.
    let parity = 0
    for (const char of url.pathname) parity ^= char.charCodeAt(0) & 1
    const now = performance.now()
    const endpoint = hosts[parity].retryAt <= now ? hosts[parity] : hosts[1 - parity]
    if (endpoint.retryAt > now) return canonical(request)
    url.hostname = endpoint.host
    // A firewall can silently drop a regional connection. Bound the wait
    // for headers only, so slow bodies still have time to finish.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4000)
    let response: Response | undefined
    try {
      response = await send(new Request(url, {
        cache: request.cache,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([controller.signal, request.signal]),
      }))
    } catch {
      request.signal.throwIfAborted()
    } finally {
      clearTimeout(timer)
    }
    // Discard headers that arrived after the timeout. Sparse chunks really
    // can be missing, and throttling must reach the caller's retry policy.
    if (response && !controller.signal.aborted && !request.signal.aborted &&
        (response.ok || response.status === 404 || response.status === 429 || response.status === 503)) {
      return response
    }
    if (response?.body) void response.body.cancel().catch(() => {})
    request.signal.throwIfAborted()
    endpoint.retryAt = performance.now() + 60_000
    return canonical(request)
  }
}
