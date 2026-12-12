import packageJson from '../package.json' with { type: 'json' };
import manifest from '../../../models/dental-segmentator.manifest.json' with { type: 'json' };

const ASSET = manifest.assets[0];

export const APP = Object.freeze({
  id: 'dental-segmentator',
  title: 'DentalSegmentator',
  version: packageJson.version,
});

export const MODEL = Object.freeze({
  id: ASSET.id,
  filename: ASSET.filename,
  bytes: ASSET.bytes,
  sha256: ASSET.sha256,
  url: `${manifest.base_url}${ASSET.filename}`,
  patch: Object.freeze([...ASSET.patch]),
  spacing: Object.freeze([...ASSET.spacing]),
  transposeForward: Object.freeze([...ASSET.transpose_forward]),
  numClasses: ASSET.num_classes,
  ctIntensity: Object.freeze({ ...ASSET.ct_intensity }),
  license: manifest.license,
});

export const DENTAL_CLASSES = Object.freeze([
  { id: 1, key: 'upper-skull', name: 'Upper Skull & Maxilla', rgba: [245, 158, 11, 130], hex: '#f59e0b' },
  { id: 2, key: 'mandible', name: 'Mandible', rgba: [6, 182, 212, 135], hex: '#06b6d4' },
  { id: 3, key: 'upper-teeth', name: 'Upper Teeth', rgba: [34, 197, 94, 155], hex: '#22c55e' },
  { id: 4, key: 'lower-teeth', name: 'Lower Teeth', rgba: [99, 102, 241, 155], hex: '#6366f1' },
  { id: 5, key: 'mandibular-canal', name: 'Mandibular Canal (IAN)', rgba: [239, 68, 68, 200], hex: '#ef4444' },
]);

export const DEFAULTS = Object.freeze({
  stepSize: 0.75,
  exportStlClass: 'teeth',
  backend: 'auto',
});

export function validateDentalSegOptions(raw = {}) {
  const stepSize = raw.stepSize ?? DEFAULTS.stepSize;
  if (!Number.isFinite(stepSize) || stepSize < 0.5 || stepSize > 1.0) {
    throw new RangeError('stepSize must be between 0.50 and 1.00.');
  }
  const backend = raw.backend ?? DEFAULTS.backend;
  if (!['auto', 'webgpu', 'wasm'].includes(backend)) {
    throw new RangeError(`Unsupported backend "${backend}"; expected auto, webgpu, or wasm.`);
  }
  const exportStlClass = raw.exportStlClass ?? DEFAULTS.exportStlClass;
  const allowedStl = ['none', 'teeth', 'mandible', 'upper-skull', 'upper-teeth', 'lower-teeth', 'mandibular-canal'];
  if (!allowedStl.includes(exportStlClass)) {
    throw new RangeError(`Unsupported exportStlClass "${exportStlClass}".`);
  }
  return { stepSize, backend, exportStlClass };
}
