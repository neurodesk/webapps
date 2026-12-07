/**
 * Asset resolution, caching, and SHA-256 verification for HippUnfold v2.4.1
 * models (T1w, T2w, contrast-agnostic synthseg_v0.2 — all 5 folds each),
 * templates (CITI168, upenn), and surface atlas (multihist7sgi).
 *
 * Remote URLs come strictly from `models/hippunfold.manifest.json` (immutable
 * Hugging Face commit URLs) or the app's bundled offline asset directory.
 */

export const SUPPORTED_MODELS = Object.freeze(['t1w', 't2w', 'synthseg']);
export const SUPPORTED_DENSITIES = Object.freeze(['512', '2k', '8k', '18k']);
export const SUPPORTED_HEMIS = Object.freeze(['L', 'R']);

export const DEFAULT_FOLD_BY_MODEL = Object.freeze({
  t1w: 2,
  t2w: 3,
  synthseg: 1,
});

export function foldListForMode(modelKey, ensemble = false, defaultFold = null) {
  if (!SUPPORTED_MODELS.includes(modelKey)) {
    throw new Error(`Unsupported model "${modelKey}". Expected one of: ${SUPPORTED_MODELS.join(', ')}`);
  }
  if (ensemble) return [0, 1, 2, 3, 4];
  const f = defaultFold ?? DEFAULT_FOLD_BY_MODEL[modelKey] ?? 0;
  return [f];
}

export async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is required for SHA-256 verification.');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const CACHE_NAME = 'neurodesk-hippunfold-assets-v1';

/**
 * Create a browser or Node asset loader backed by a manifest map of
 * `{ [assetKey]: { url, sha256, bytes, offlinePath? } }`.
 */
export function createAssetLoader({
  manifest,
  offlineBaseUrl = null,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  onProgress = null,
}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('createAssetLoader requires a manifest object.');
  }
  const memoryCache = new Map();

  async function readFromCacheStorage(url) {
    if (typeof caches === 'undefined') return null;
    try {
      const cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(url);
      if (!hit) return null;
      return new Uint8Array(await hit.arrayBuffer());
    } catch {
      return null;
    }
  }

  async function writeToCacheStorage(url, bytes) {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    } catch {
      // CacheStorage may be unavailable or full; proceed without persistence
    }
  }

  async function fetchWithProgress(url, signal, label) {
    const resp = await fetchImpl(url, { signal });
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${label} (${resp.status} ${resp.statusText})`);
    }
    const total = Number(resp.headers.get('content-length') || 0);
    if (!resp.body || !onProgress) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      onProgress?.({ key: label, loaded: buf.byteLength, total: total || buf.byteLength });
      return buf;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress({ key: label, loaded, total: total || loaded });
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function loadAsset(key, { signal, verify = true } = {}) {
    if (memoryCache.has(key)) {
      return memoryCache.get(key);
    }
    const entry = manifest[key];
    if (!entry) {
      throw new Error(`Unknown HippUnfold asset key: ${key}`);
    }

    let bytes = null;

    // 1. Prefer bundled offline asset when available
    if (offlineBaseUrl && entry.offlinePath) {
      const localUrl = `${offlineBaseUrl.replace(/\/$/, '')}/${entry.offlinePath.replace(/^\//, '')}`;
      try {
        bytes = await fetchWithProgress(localUrl, signal, key);
      } catch {
        // Fall through to CacheStorage / remote URL
      }
    }

    // 2. Check CacheStorage for remote URL
    if (!bytes && entry.url) {
      bytes = await readFromCacheStorage(entry.url);
    }

    // 3. Fetch from pinned remote URL
    if (!bytes) {
      if (!entry.url) {
        throw new Error(`Asset ${key} has no url and was not found offline.`);
      }
      bytes = await fetchWithProgress(entry.url, signal, key);
      if (verify && entry.sha256) {
        const digest = await sha256Hex(bytes);
        if (digest !== entry.sha256) {
          throw new Error(`SHA-256 mismatch for ${key}: expected ${entry.sha256}, got ${digest}`);
        }
      }
      await writeToCacheStorage(entry.url, bytes);
    } else if (verify && entry.sha256) {
      const digest = await sha256Hex(bytes);
      if (digest !== entry.sha256) {
        // Cached copy corrupted — re-fetch once
        bytes = await fetchWithProgress(entry.url, signal, key);
        const retryDigest = await sha256Hex(bytes);
        if (retryDigest !== entry.sha256) {
          throw new Error(`SHA-256 mismatch for ${key}: expected ${entry.sha256}, got ${retryDigest}`);
        }
        await writeToCacheStorage(entry.url, bytes);
      }
    }

    // Don't hold 60 MB ONNX fold weights in memoryCache indefinitely
    if (!key.startsWith('model:')) {
      memoryCache.set(key, bytes);
    }
    return bytes;
  }

  async function loadText(key, opts = {}) {
    let bytes = await loadAsset(key, opts);
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return new TextDecoder().decode(bytes);
  }

  return { loadAsset, loadText, manifest };
}

/**
 * Helper to convert `models/hippunfold.manifest.json` (scientific-assets-v1) into a flat
 * lookup map keyed by logical HippUnfold asset names.
 */
export function indexManifestAssets(manifestJson) {
  const map = {};
  for (const asset of manifestJson.assets || []) {
    if (asset.key) {
      map[asset.key] = asset;
    }
  }
  return map;
}
