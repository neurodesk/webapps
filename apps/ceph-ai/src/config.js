import packageJson from '../package.json' with { type: 'json' };
import manifest from '../../../models/ceph-ai.manifest.json' with { type: 'json' };

const ASSET = manifest.assets[0];

export const APP = Object.freeze({
  id: 'ceph-ai',
  title: 'Ceph AI',
  version: packageJson.version,
});

export const MODEL = Object.freeze({
  name: manifest.model.name,
  architecture: manifest.model.architecture,
  filename: ASSET.filename,
  bytes: ASSET.bytes,
  sha256: ASSET.sha256,
  url: `${manifest.base_url}${ASSET.filename}`,
  imageSize: manifest.model.image_size,
  heatmapSize: manifest.model.heatmap_size,
  inputName: manifest.model.input,
  outputName: manifest.model.output,
  mean: Object.freeze([...manifest.model.mean]),
  std: Object.freeze([...manifest.model.std]),
  license: manifest.license,
});

export const VERIFIED_AARIZ_EXAMPLE = Object.freeze({
  filename: 'aariz-clinical-lateral-ceph.png',
  sha256: '2ce27295f8c8d2d5f3b322a2704cfb22d20602586e3e6e194cdbf86d48735cff',
  pixelSpacingMm: 0.1,
  citation: 'Khalid et al., Scientific Data 2025 (DOI: 10.1038/s41597-025-05542-3), CC BY 4.0',
});

export const DEFAULTS = Object.freeze({
  confidenceThreshold: 0.25,
  flipHorizontal: false,
  backend: 'auto',
});

export function isVerifiedAarizExample(meta) {
  return Boolean(
    meta
    && meta.name === VERIFIED_AARIZ_EXAMPLE.filename
    && meta.sha256 === VERIFIED_AARIZ_EXAMPLE.sha256,
  );
}

export function validateCephAiOptions(raw = {}) {
  const confidenceThreshold = raw.confidenceThreshold ?? DEFAULTS.confidenceThreshold;
  if (!Number.isFinite(confidenceThreshold) || confidenceThreshold < 0.05 || confidenceThreshold > 0.9) {
    throw new RangeError('confidenceThreshold must be between 0.05 and 0.90.');
  }
  const backend = raw.backend ?? DEFAULTS.backend;
  if (!['auto', 'webgpu', 'wasm'].includes(backend)) {
    throw new RangeError(`Unsupported backend "${backend}"; expected auto, webgpu, or wasm.`);
  }
  const flipHorizontal = Boolean(raw.flipHorizontal ?? DEFAULTS.flipHorizontal);
  let pixelSpacingMm = raw.pixelSpacingMm ?? null;
  if (pixelSpacingMm !== null && pixelSpacingMm !== undefined && pixelSpacingMm !== '') {
    pixelSpacingMm = Number(pixelSpacingMm);
    if (!Number.isFinite(pixelSpacingMm) || pixelSpacingMm < 0.01 || pixelSpacingMm > 2.0) {
      throw new RangeError('pixelSpacingMm must be between 0.01 and 2.00 mm/px.');
    }
  } else {
    pixelSpacingMm = null;
  }
  return {
    confidenceThreshold,
    backend,
    flipHorizontal,
    pixelSpacingMm,
  };
}
