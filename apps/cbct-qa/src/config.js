import examples from '../examples.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };

export const APP = {
  id: 'cbct-qa',
  title: 'CBCT QA',
  version: packageJson.version,
};

export const DEFAULTS = {
  binWidthMm: 0.1,
  beadThresholdHu: 1200,
};

export const LIMITS = {
  binWidthMm: { min: 0.05, max: 0.5 },
  beadThresholdHu: { min: 400, max: 3000 },
};

// RAS millimetres. The inner sampling radius is 3 mm after the 1.5 mm margin.
// See docs/quality/verified-example-review.md for mask and background checks.
const catphan = examples.find(example => example.id === 'radrepro-catphan');
const catphanProtocol = {
  name: 'RadRepro v2 · Elekta Linac B · Catphan',
  intensityUnit: 'stored units',
  inserts: [
    { name: 'Air', center: [-0.057, 55.652, 31.0], radius: 4.5, nominalHu: null },
    { name: 'Air2', center: [1.0, -61.0, 29.0], radius: 4.5, nominalHu: null },
    { name: 'Delrin', center: [-58.0, -3.0, 29.0], radius: 4.5, nominalHu: null },
    { name: 'LDPE', center: [59.0, -2.0, 31.0], radius: 4.5, nominalHu: null },
    { name: 'PMP', center: [28.943, 48.652, 29.0], radius: 4.5, nominalHu: null },
    { name: 'Polystyrene', center: [30.0, -52.0, 27.0], radius: 4.5, nominalHu: null },
    { name: 'Teflon', center: [-29.195, 47.54, 30.995], radius: 4.5, nominalHu: null },
  ],
  backgroundRoi: { center: [0, -2.5, 29], radius: 5, zHalfSpanMm: 3, nominalHu: null },
  uniformityRoi: { centerXy: [0, -2.5], z: -71, centerRadiusMm: 6, rimOffsetMm: 55, rimRadiusMm: 5 },
};

export function verifiedProtocol(meta) {
  const file = catphan.files[0];
  if (meta?.name === file.name && meta.sha256 === file.sha256) return structuredClone(catphanProtocol);
  return isVerifiedCbctQaPhantom(meta) ? structuredClone(VERIFIED_PHANTOM.protocol) : null;
}

export const VERIFIED_PHANTOM = {
  name: 'synthetic-cbct-qa.nii.gz',
  sha256: 'b5f4fbf850320c7ee7179bbd2ff005ce0bd9179acd0e87f6eb7e7c68df7d5e86',
  protocol: {
    name: 'NeuroDesk Synthetic SEDENTEXCT-Style Phantom',
    mtfRoi: { zMin: -15, zMax: -9, xMin: -12, xMax: 12, yMin: -12, yMax: 12, edgeAngleDeg: 5 },
    inserts: [
      { name: 'PTFE', center: [16, 14, 0], radius: 6, nominalHu: 950 },
      { name: 'PMMA', center: [-16, 14, 0], radius: 6, nominalHu: 120 },
      { name: 'LDPE', center: [16, -14, 0], radius: 6, nominalHu: -100 },
      { name: 'Air', center: [-16, -14, 0], radius: 6, nominalHu: -1000 },
    ],
    backgroundRoi: { center: [0, 0, 0], radius: 5, zHalfSpanMm: 3 },
    uniformityRoi: { z: 16, centerRadiusMm: 6, rimOffsetMm: 22, rimRadiusMm: 5 },
    beads: {
      origin: [-10, -10, 14],
      plusX: [10, -10, 14],
      plusY: [-10, 10, 14],
      minusZ: [-10, -10, -6],
      nominalSpacingMm: 20.0,
    },
  },
};

export function isVerifiedCbctQaPhantom(meta) {
  return Boolean(meta && meta.name === VERIFIED_PHANTOM.name && meta.sha256 === VERIFIED_PHANTOM.sha256);
}

export function validateQaOptions(raw = {}) {
  const binWidthMm = Number(raw.binWidthMm ?? DEFAULTS.binWidthMm);
  if (!Number.isFinite(binWidthMm) || binWidthMm < LIMITS.binWidthMm.min || binWidthMm > LIMITS.binWidthMm.max) {
    throw new Error(`binWidthMm must be between ${LIMITS.binWidthMm.min} and ${LIMITS.binWidthMm.max} mm.`);
  }
  const beadThresholdHu = Number(raw.beadThresholdHu ?? DEFAULTS.beadThresholdHu);
  if (!Number.isFinite(beadThresholdHu) || beadThresholdHu < LIMITS.beadThresholdHu.min || beadThresholdHu > LIMITS.beadThresholdHu.max) {
    throw new Error(`beadThresholdHu must be between ${LIMITS.beadThresholdHu.min} and ${LIMITS.beadThresholdHu.max} HU.`);
  }
  return { binWidthMm, beadThresholdHu };
}
