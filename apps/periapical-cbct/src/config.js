import packageJson from '../package.json' with { type: 'json' };

export const APP = {
  id: 'periapical-cbct',
  title: 'Periapical CBCT',
  version: packageJson.version,
};

export const DEFAULTS = {
  lowerHu: -850,
  upperHu: 200,
  maxRadiusMm: 16,
  detachCanal: true,
};

export const LIMITS = {
  lowerHu: { min: -1000, max: -100 },
  upperHu: { min: -500, max: 500 },
  maxRadiusMm: { min: 4, max: 40 },
};

export const VERIFIED_PHANTOM = {
  t1Name: 'synthetic-periapical-t1.nii.gz',
  t1Sha256: '9eed5da70eb40ccac98a39d62bf5809036ca8835bf5c95bfb0c78883435fd5b3',
  t2Name: 'synthetic-periapical-t2.nii.gz',
  t2Sha256: '78eeeb97df1ef0491c021d3955db4cd85e4ca1dd9719ddc0e6a9a648ee93e789',
  seedRasMm: [0, 0, -4.5],
};

export function isVerifiedPeriapicalT1(meta) {
  return Boolean(meta && meta.name === VERIFIED_PHANTOM.t1Name && meta.sha256 === VERIFIED_PHANTOM.t1Sha256);
}

export function isVerifiedPeriapicalT2(meta) {
  return Boolean(meta && meta.name === VERIFIED_PHANTOM.t2Name && meta.sha256 === VERIFIED_PHANTOM.t2Sha256);
}

export function validatePeriapicalOptions(raw = {}) {
  const lowerHu = Number(raw.lowerHu ?? DEFAULTS.lowerHu);
  if (!Number.isFinite(lowerHu) || lowerHu < LIMITS.lowerHu.min || lowerHu > LIMITS.lowerHu.max) {
    throw new Error(`lowerHu must be between ${LIMITS.lowerHu.min} and ${LIMITS.lowerHu.max} HU.`);
  }
  const upperHu = Number(raw.upperHu ?? DEFAULTS.upperHu);
  if (!Number.isFinite(upperHu) || upperHu < LIMITS.upperHu.min || upperHu > LIMITS.upperHu.max) {
    throw new Error(`upperHu must be between ${LIMITS.upperHu.min} and ${LIMITS.upperHu.max} HU.`);
  }
  if (lowerHu >= upperHu) {
    throw new Error('lowerHu must be strictly less than upperHu.');
  }
  const maxRadiusMm = Number(raw.maxRadiusMm ?? DEFAULTS.maxRadiusMm);
  if (!Number.isFinite(maxRadiusMm) || maxRadiusMm < LIMITS.maxRadiusMm.min || maxRadiusMm > LIMITS.maxRadiusMm.max) {
    throw new Error(`maxRadiusMm must be between ${LIMITS.maxRadiusMm.min} and ${LIMITS.maxRadiusMm.max} mm.`);
  }
  const detachCanal = raw.detachCanal !== undefined ? Boolean(raw.detachCanal) : DEFAULTS.detachCanal;
  return { lowerHu, upperHu, maxRadiusMm, detachCanal };
}
