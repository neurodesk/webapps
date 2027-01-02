import { fetchWithRetry } from '@neurodesk/webapp-components/fetch';
import {
  decodeNiftiBuffer as gunzipNifti,
  isValidNifti1,
  parseNiftiHeader,
  readNiftiImageData,
} from '@neurodesk/webapp-components/file-io/nifti';

const ATLAS_CACHE = 'lnm-assets-v1';

const DTYPE_INFO = {
  2: { Ctor: Uint8Array, name: 'UINT8' },
  4: { Ctor: Int16Array, name: 'INT16' },
  8: { Ctor: Int32Array, name: 'INT32' },
  16: { Ctor: Float32Array, name: 'FLOAT32' },
  64: { Ctor: Float64Array, name: 'FLOAT64' },
  256: { Ctor: Int8Array, name: 'INT8' },
  512: { Ctor: Uint16Array, name: 'UINT16' },
  768: { Ctor: Uint32Array, name: 'UINT32' },
};

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
}

function extractDims(header) {
  const dimCount = Number(header.dims?.[0]);
  if (dimCount === 3 || (dimCount === 4 && Number(header.dims[4]) === 1)) {
    return [Number(header.dims[1]), Number(header.dims[2]), Number(header.dims[3])];
  }
  throw new Error(`Unsupported NIfTI dimensions: ${header.dims?.join('x')}`);
}

function dimsEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length &&
    a.every((value, index) => value === b[index]);
}

export async function decodeNiftiBuffer(arrayBuffer) {
  const buffer = await gunzipNifti(toArrayBuffer(arrayBuffer));
  if (!isValidNifti1(buffer)) {
    throw new Error('Input is not a NIfTI file');
  }

  const parsed = parseNiftiHeader(buffer);
  const info = DTYPE_INFO[parsed.datatype];
  if (!info) {
    throw new Error(`Unsupported NIfTI datatype: ${parsed.datatype}`);
  }
  const dims = extractDims(parsed);
  const scaled = parsed.sclSlope !== 1 || parsed.sclInter !== 0;
  const { data } = readNiftiImageData(buffer, scaled ? Float32Array : info.Ctor);
  const header = {
    ...parsed,
    datatypeCode: parsed.datatype,
    scl_slope: parsed.sclSlope,
    scl_inter: parsed.sclInter,
    affine: parsed.affine.map(row => Array.from(row)),
  };

  return { data, dims, dtype: info.name, header };
}

async function loadManifest() {
  if (typeof fetch === 'undefined') {
    throw new Error('fetch is required to load atlas manifest');
  }
  const response = await fetch('./models/manifest.json');
  if (!response.ok) {
    throw new Error(`Failed to load manifest: HTTP ${response.status}`);
  }
  return response.json();
}

async function fetchAtlasBuffer(manifestEntry, signal) {
  if (typeof fetch === 'undefined') {
    throw new Error('fetch is required to load atlas asset');
  }
  let cache = null;
  if (typeof caches !== 'undefined') cache = await caches.open(ATLAS_CACHE);
  return fetchCacheFirst(manifestEntry.sourceUrl, manifestEntry.cacheKey, cache, {
    signal,
    checksum: manifestEntry.checksum,
    sizeBytes: manifestEntry.sizeBytes,
  });
}

async function loadConnectomeIndex(manifestEntry, cache) {
  const indexCacheKey = manifestEntry.cacheKey
    ? `${manifestEntry.cacheKey}:index`
    : null;
  const indexUrl = manifestEntry.indexSourceUrl;
  if (!indexUrl) {
    throw new Error(`Connectome ${manifestEntry.id} missing indexSourceUrl`);
  }
  const indexBuf = await fetchCacheFirst(indexUrl, indexCacheKey, cache);
  return JSON.parse(new TextDecoder('utf-8').decode(indexBuf));
}

// Phase 4: load a connectome pack (.bin + companion index.json) via the
// same Cache Storage path the atlas-loader uses for atlases. Returns the
// raw ArrayBuffer for the .bin plus the parsed index.
//
// Phase 37: optional `onProgress` callback fires during the .bin
// streaming download (the .bin is the heavy fetch — ~30 MB for the
// Yeo7 FC pack). Cache hits skip the callback.
export async function loadConnectomeFromManifest(connectomeAssetId, { manifest, onProgress } = {}) {
  const assetManifest = manifest || await loadManifest();
  const manifestEntry = assetManifest.connectomeAssets?.find(
    a => a.id === connectomeAssetId
  );
  if (!manifestEntry) {
    throw new Error(`Connectome asset not found: ${connectomeAssetId}`);
  }
  if (manifestEntry.supportStatus !== 'supported') {
    throw new Error(`Connectome asset is not supported: ${connectomeAssetId}`);
  }

  // Fetch + cache the .bin under the same lnm-assets-v1 cache used for atlases.
  let cache = null;
  if (typeof caches !== 'undefined') {
    cache = await caches.open(ATLAS_CACHE);
  }
  const arrayBuffer = await fetchCacheFirst(
    manifestEntry.sourceUrl,
    manifestEntry.cacheKey,
    cache,
    { onProgress, label: connectomeAssetId, checksum: manifestEntry.checksum, sizeBytes: manifestEntry.sizeBytes }
  );

  // The companion index.json is small (~hundreds of bytes); fetch and cache it
  // under cacheKey + ':index' so the byte-offsets round-trip too.
  const index = await loadConnectomeIndex(manifestEntry, cache);

  return { arrayBuffer, index, manifestEntry };
}

export async function loadConnectomeChannelsFromManifest(connectomeAssetId, channelIds, {
  manifest,
  onProgress
} = {}) {
  const assetManifest = manifest || await loadManifest();
  const manifestEntry = assetManifest.connectomeAssets?.find(
    a => a.id === connectomeAssetId
  );
  if (!manifestEntry) {
    throw new Error(`Connectome asset not found: ${connectomeAssetId}`);
  }
  if (manifestEntry.supportStatus !== 'supported') {
    throw new Error(`Connectome asset is not supported: ${connectomeAssetId}`);
  }

  let cache = null;
  if (typeof caches !== 'undefined') cache = await caches.open(ATLAS_CACHE);
  const index = await loadConnectomeIndex(manifestEntry, cache);

  const requested = new Set((channelIds || []).map(id => String(id)));
  if (!Array.isArray(index.shards) || index.shards.length === 0 || requested.size === 0) {
    return loadConnectomeFromManifest(connectomeAssetId, { manifest: assetManifest, onProgress });
  }

  const shards = [];
  for (const shard of index.shards) {
    const labels = (shard.channelLabels || []).map(id => String(id));
    const neededLabels = labels.filter(label => requested.has(label));
    if (neededLabels.length === 0) continue;
    const arrayBuffer = await fetchCacheFirst(
      shard.sourceUrl,
      shard.cacheKey || `${manifestEntry.cacheKey}:shard:${shard.id || shards.length}`,
      cache,
      { onProgress, label: shard.id || connectomeAssetId }
    );
    shards.push({ shard, arrayBuffer, neededLabels });
  }
  if (shards.length === 0) {
    throw new Error(`No connectome shards cover requested channels: ${Array.from(requested).join(',')}`);
  }
  return { index, manifestEntry, shards };
}

// Shared fetch+cache helper. Returns ArrayBuffer. Uses the URL itself as
// the cache key — Chromium's Cache Storage rejects bare strings that
// resemble URL schemes (e.g. 'yeo7-fc-pack-adhd200-n30-v1' parses as a
// scheme name and fails). The manifest's cacheKey is folded into the URL
// search-params so different versions of the same source URL don't collide.
//
// Exported for unit testing (Phase 33 audit) — production callers go
// through fetchAtlasBuffer / loadConnectomeFromManifest.
//
// Phase 37: optional onProgress({ received, total, label }) callback fires
// during streaming download. The atlases (Yeo7 ~70 KB) are too small to
// matter, but the FC pack (~30 MB) is worth surfacing — silently
// stalling for 10-30 s on a slow link without progress is a user-
// experience cliff. Cache hits skip the callback (instant).
async function verifyAssetIntegrity(buffer, { checksum, sizeBytes, url } = {}) {
  if (Number.isInteger(sizeBytes) && sizeBytes > 0 && buffer.byteLength !== sizeBytes) {
    throw new Error(`Integrity check failed for ${url}: expected ${sizeBytes} bytes, got ${buffer.byteLength}`);
  }
  const expected = typeof checksum === 'string' ? checksum.replace(/^sha256:/i, '').toLowerCase() : '';
  if (/^[0-9a-f]{64}$/.test(expected) && typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (actual !== expected) {
      throw new Error(`Integrity check failed for ${url}: expected sha256:${expected}, got sha256:${actual}`);
    }
  }
}

export async function fetchCacheFirst(url, cacheKey, cache, options = {}) {
  const { onProgress, label, signal, checksum, sizeBytes } = options;
  signal?.throwIfAborted();
  const cacheUrl = cacheKey ? `${url}#${encodeURIComponent(cacheKey)}` : url;
  if (cache) {
    const hit = await cache.match(cacheUrl);
    signal?.throwIfAborted();
    if (hit) {
      const cachedBuf = await hit.arrayBuffer();
      try {
        await verifyAssetIntegrity(cachedBuf, { checksum, sizeBytes, url });
        return cachedBuf;
      } catch {
        try { await cache.delete?.(cacheUrl); } catch { /* non-fatal */ }
      }
    }
  }
  const response = await fetchWithRetry(url, { signal }, { retryTransient: true });
  if (!response.ok) throw new Error(`fetch ${url} -> HTTP ${response.status}`);

  // Stream-read for progress reporting if a callback is provided AND
  // the response body is a streamable ReadableStream (it is in browsers
  // and modern Node fetch). Fall back to the simple arrayBuffer path
  // when no callback or no streaming.
  let buf;
  if (onProgress && response.body && typeof response.body.getReader === 'function') {
    const total = parseInt(response.headers.get('content-length'), 10) || 0;
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (Number.isInteger(sizeBytes) && sizeBytes > 0 && received > sizeBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Integrity check failed for ${url}: response exceeded ${sizeBytes} bytes`);
      }
      try { onProgress({ received, total, label: label || cacheKey || url }); }
      catch (e) { /* progress is best-effort */ }
    }
    buf = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    await verifyAssetIntegrity(buf.buffer, { checksum, sizeBytes, url });
    if (cache) {
      try {
        const cachedResponse = new Response(buf, {
          headers: response.headers,
          status: response.status,
          statusText: response.statusText
        });
        await cache.put(cacheUrl, cachedResponse);
      } catch (e) { /* non-fatal */ }
    }
    return buf.buffer;
  }

  const arrayBuffer = await response.arrayBuffer();
  await verifyAssetIntegrity(arrayBuffer, { checksum, sizeBytes, url });
  if (cache) {
    try {
      const cachedResponse = new Response(arrayBuffer.slice(0), {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText
      });
      await cache.put(cacheUrl, cachedResponse);
    } catch (e) { /* non-fatal: continue without cache */ }
  }
  return arrayBuffer;
}

export async function loadAtlasFromManifest(atlasAssetId, { manifest, subcorticalAssetId, signal } = {}) {
  const assetManifest = manifest || await loadManifest();
  const manifestEntry = assetManifest.atlasAssets?.find(asset => asset.id === atlasAssetId);
  if (!manifestEntry) {
    throw new Error(`Atlas asset not found: ${atlasAssetId}`);
  }
  if (manifestEntry.supportStatus !== 'supported') {
    throw new Error(`Atlas asset is not supported: ${atlasAssetId}`);
  }

  const arrayBuffer = await fetchAtlasBuffer(manifestEntry, signal);
  const decoded = await decodeNiftiBuffer(arrayBuffer);
  if (!dimsEqual(decoded.dims, manifestEntry.dims)) {
    throw new Error(
      `Atlas dims ${decoded.dims.join('x')} do not match manifest ${manifestEntry.dims.join('x')}`
    );
  }

  if (subcorticalAssetId) {
    const sub = await loadAtlasFromManifest(subcorticalAssetId, { manifest: assetManifest, signal });
    if (!dimsEqual(decoded.dims, sub.dims) || JSON.stringify(decoded.header.affine) !== JSON.stringify(sub.header.affine)) {
      throw new Error('Harvard–Oxford components must share the same grid and affine');
    }
    const { data, labels } = mergeHarvardOxford(decoded.data, sub.data, manifestEntry.labels, sub.manifestEntry.labels);
    return { data, dims: decoded.dims, header: decoded.header, parcelLabels: labels, manifestEntry: { ...manifestEntry, parcelLabels: labels } };
  }
  return {
    data: decoded.data,
    dims: decoded.dims,
    // Phase 6.2: surface the NIfTI header so callers can grab the world
    // affine for affine-aware resampling onto the atlas grid.
    header: decoded.header,
    manifestEntry,
    networkLabels: manifestEntry.networkLabels,
    parcelLabels: manifestEntry.parcelLabels
  };
}

// A disjoint label map: retain named subcortical structures before cortical parcels.
export function mergeHarvardOxford(cortical, subcortical, corticalLabels, subcorticalLabels) {
  if (cortical.length !== subcortical.length) throw new Error('Atlas lengths differ');
  const excluded = new Set([0, 1, 2, 3, 12, 13, 14]);
  const labels = { ...corticalLabels };
  for (const [key, name] of Object.entries(subcorticalLabels)) {
    if (!excluded.has(Number(key))) labels[48 + Number(key)] = name;
  }
  const data = new Uint16Array(cortical.length);
  for (let i = 0; i < data.length; i++) {
    const label = subcortical[i];
    data[i] = excluded.has(label) ? cortical[i] : 48 + label;
  }
  return { data, labels };
}
