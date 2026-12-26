import packageJson from '../package.json' with { type: 'json' };

export const APP = {
  id: 'smile-design',
  title: 'Smile Design',
  version: packageJson.version,
};

export const LIMITS = {
  mmPerPx: { min: 0.005, max: 5.0 },
};

export const SMILE_LANDMARK_DEFS = [
  { id: 'pupilRight', label: 'Right pupil (image left)' },
  { id: 'pupilLeft', label: 'Left pupil (image right)' },
  { id: 'facialMidTop', label: 'Facial midline top (glabella)' },
  { id: 'facialMidBot', label: 'Facial midline bottom (chin)' },
  { id: 'commissureRight', label: 'Right lip commissure' },
  { id: 'commissureLeft', label: 'Left lip commissure' },
  { id: 'dentalMidline', label: 'Maxillary dental midline' },
  { id: 'tooth13Distal', label: 'Tooth 13 visible distal' },
  { id: 'tooth12Distal', label: 'Tooth 12 visible distal' },
  { id: 'tooth11Distal', label: 'Tooth 11 visible distal' },
  { id: 'tooth11Zenith', label: 'Tooth 11 gingival zenith' },
  { id: 'tooth11Incisal', label: 'Tooth 11 incisal edge' },
  { id: 'tooth21Zenith', label: 'Tooth 21 gingival zenith' },
  { id: 'tooth21Incisal', label: 'Tooth 21 incisal edge' },
  { id: 'tooth21Distal', label: 'Tooth 21 visible distal' },
  { id: 'tooth22Distal', label: 'Tooth 22 visible distal' },
  { id: 'tooth23Distal', label: 'Tooth 23 visible distal' },
  { id: 'tooth13Incisal', label: 'Tooth 13 cusp tip (optional Sarver arc)' },
  { id: 'tooth23Incisal', label: 'Tooth 23 cusp tip (optional Sarver arc)' },
  { id: 'lowerLipMid', label: 'Lower lip superior border midline (optional Sarver arc)' },
];

export const VERIFIED_PHANTOM = {
  name: 'synthetic-smile-photo.png',
  sha256: 'd9c40dfc0ebb04ad4b877209b55bd7c687d9a052094edc3619051968d8d60256',
  mmPerPx: 0.2,
};

export function isVerifiedSmilePhantom(meta) {
  return Boolean(meta && meta.name === VERIFIED_PHANTOM.name && meta.sha256 === VERIFIED_PHANTOM.sha256);
}

export function validateMmPerPx(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < LIMITS.mmPerPx.min || val > LIMITS.mmPerPx.max) {
    throw new Error(`mmPerPx must be between ${LIMITS.mmPerPx.min} and ${LIMITS.mmPerPx.max} mm/px.`);
  }
  return val;
}

export function executeValidatedSmileRun({
  hasPhoto,
  rawScale,
  clearResults,
  beginProgress,
  run,
  onError,
}) {
  clearResults?.();
  beginProgress?.();
  try {
    if (!hasPhoto) {
      throw new Error('Load a frontal smile photograph first.');
    }
    const mmPerPx = validateMmPerPx(rawScale);
    return run(mmPerPx);
  } catch (err) {
    clearResults?.();
    onError?.(err);
    throw err;
  }
}
