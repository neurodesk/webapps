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
