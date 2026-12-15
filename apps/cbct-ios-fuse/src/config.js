import packageJson from '../package.json' with { type: 'json' };

export const APP = {
  id: 'cbct-ios-fuse',
  title: 'CBCT-IOS Fuse',
  version: packageJson.version,
};

export const REGISTRATION_MODES = ['fiducial-plus-icp', 'fiducial-only', 'icp-only'];

export const DEFAULTS = {
  mode: 'fiducial-plus-icp',
  thresholdHu: 1200,
  trimFraction: 0.85,
  maxIterations: 60,
};

export const LIMITS = {
  thresholdHu: { min: 300, max: 2500 },
  trimFraction: { min: 0.5, max: 1.0 },
  maxIterations: { min: 10, max: 120 },
};

export const FIDUCIAL_IDS = ['46', '43', '33', '36'];

export const VERIFIED_PHANTOM = {
  cbctName: 'synthetic-fuse-cbct.nii.gz',
  cbctSha256: '125db77d72bbd5044c5aecbffad4bbbbfc62871a1e6416e5cce3317bf895843b',
  iosName: 'synthetic-fuse-ios.stl',
  iosSha256: '44df3442d6aa79fc159af16522a840cff348cc3e39712c3978e7e61625d7024b',
};

export function isVerifiedFusePhantom(cbctMeta, iosMeta) {
  return Boolean(
    cbctMeta
    && iosMeta
    && cbctMeta.name === VERIFIED_PHANTOM.cbctName
    && cbctMeta.sha256 === VERIFIED_PHANTOM.cbctSha256
    && iosMeta.name === VERIFIED_PHANTOM.iosName
    && iosMeta.sha256 === VERIFIED_PHANTOM.iosSha256,
  );
}

export function validateFusionOptions(raw = {}) {
  const mode = raw.mode ?? DEFAULTS.mode;
  if (!REGISTRATION_MODES.includes(mode)) {
    throw new Error(`Invalid registration mode "${mode}".`);
  }
  const thresholdHu = Number(raw.thresholdHu ?? DEFAULTS.thresholdHu);
  if (!Number.isFinite(thresholdHu) || thresholdHu < LIMITS.thresholdHu.min || thresholdHu > LIMITS.thresholdHu.max) {
    throw new Error(`thresholdHu must be between ${LIMITS.thresholdHu.min} and ${LIMITS.thresholdHu.max} HU.`);
  }
  const trimFraction = Number(raw.trimFraction ?? DEFAULTS.trimFraction);
  if (!Number.isFinite(trimFraction) || trimFraction < LIMITS.trimFraction.min || trimFraction > LIMITS.trimFraction.max) {
    throw new Error(`trimFraction must be between ${LIMITS.trimFraction.min} and ${LIMITS.trimFraction.max}.`);
  }
  const maxIterations = Math.round(Number(raw.maxIterations ?? DEFAULTS.maxIterations));
  if (!Number.isFinite(maxIterations) || maxIterations < LIMITS.maxIterations.min || maxIterations > LIMITS.maxIterations.max) {
    throw new Error(`maxIterations must be between ${LIMITS.maxIterations.min} and ${LIMITS.maxIterations.max}.`);
  }
  return { mode, thresholdHu, trimFraction, maxIterations };
}
