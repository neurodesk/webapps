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

// RAS millimetres. Verified protocols are matched strictly by filename + SHA-256
// against the pinned examples manifest (or the synthetic verification phantom).
export function verifiedProtocol(meta) {
  const matched = examples.find(example =>
    example.automation?.parameters?.protocolJson
    && example.files[0]?.name === meta?.name
    && example.files[0]?.sha256 === meta?.sha256,
  );
  if (matched) return JSON.parse(matched.automation.parameters.protocolJson);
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
