import { fetchWithRetry } from '@neurodesk/webapp-components/fetch'
import { fetchModel } from '@neurodesk/webapp-components/worker'

/** @typedef {{ url: string, sha256: string, bytes: number }} ExampleAsset */

const ZARR_METADATA_KEY = /\/(?:zarr\.json|\.zattrs|\.zgroup|\.zarray|\.zmetadata)$/

function normalizeRoot(root) {
  return root.endsWith('/') ? root : `${root}/`
}

/**
 * True when `url` probes a Zarr metadata key under a commit-pinned example store root
 * whose manifest (`declaredAssets`) does not contain that key. Answering these locally
 * with a synthetic 404 prevents browser console 404 spam during Zarr v2/v3 format probes.
 *
 * @param {string} url
 * @param {Map<string, ExampleAsset>} declaredAssets
 * @param {readonly string[]} normalizedRoots
 */
export function isAbsentExampleMetadata(url, declaredAssets, normalizedRoots) {
  if (normalizedRoots.length === 0 || declaredAssets.has(url)) return false
  if (!normalizedRoots.some((root) => url.startsWith(root))) return false
  try {
    const parsed = new URL(url)
    return !parsed.search && ZARR_METADATA_KEY.test(parsed.pathname)
  } catch {
    return false
  }
}

/**
 * @param {ExampleAsset[]} assets
 * @param {import('@neurodesk/webapp-components/fetch').RetryOptions & { exampleRoots?: readonly string[] }} options
 */
export function createExampleAssetFetch(assets, options = {}) {
  const { exampleRoots = [], ...retryOptions } = options
  const declaredAssets = new Map(assets.map((asset) => [asset.url, asset]))
  const normalizedRoots = exampleRoots.filter(Boolean).map(normalizeRoot)

  /** @param {Request} request */
  return async (request) => {
    const asset = declaredAssets.get(request.url)
    if (
      !asset &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      isAbsentExampleMetadata(request.url, declaredAssets, normalizedRoots)
    ) {
      request.signal.throwIfAborted()
      return {
        response: new Response(null, { status: 404, statusText: 'Not Found' }),
        wireBytes: 0,
      }
    }
    const fetchRequest = () => fetchWithRetry(request, {}, retryOptions)
    if (
      !asset || request.method !== 'GET' ||
      ['Range', 'If-Range', 'If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since']
        .some((header) => request.headers.has(header))
    ) {
      const response = await fetchRequest()
      return { response, wireBytes: networkBytes(response, request.method) }
    }

    /** @type {Response | undefined} */
    let networkResponse
    let wireBytes = 0
    try {
      const bytes = await fetchModel({
        url: asset.url,
        integrity: { sha256: asset.sha256, bytes: asset.bytes },
      }, {
        signal: request.signal,
        async fetch() {
          networkResponse = await fetchRequest()
          wireBytes = networkBytes(networkResponse, request.method)
          // fetchModel cancels failed responses; retain the caller's HTTP error body.
          return networkResponse.ok ? networkResponse : new Response(null, {
            status: networkResponse.status,
            headers: networkResponse.headers,
          })
        },
      })
      const headers = new Headers(networkResponse?.headers)
      headers.set('Content-Length', String(bytes.byteLength))
      return {
        response: new Response(bytes, { status: networkResponse?.status ?? 200, headers }),
        wireBytes,
      }
    } catch (error) {
      request.signal.throwIfAborted()
      if (networkResponse && !networkResponse.ok) {
        return { response: networkResponse, wireBytes }
      }
      throw error
    }
  }
}

/** @param {Response} response @param {string} method */
function networkBytes(response, method) {
  const length = Number(response.headers.get('Content-Length') ?? 0)
  return method !== 'HEAD' && Number.isFinite(length) && length > 0 ? length : 0
}
