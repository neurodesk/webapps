import packageJson from '../package.json' with { type: 'json' };

export const APP = {
  id: 'root-resorption',
  title: 'Root Resorption',
  version: packageJson.version,
};

export const LIMITS = {
  t1MmPerPx: { min: 0.005, max: 2.0 },
};

export const TOOTH_IDS = ['11', '21', '12', '22', '13', '23', '31', '41'];
export const POINT_ROLES = ['incisal', 'cej', 'apex'];

export const VERIFIED_PHANTOM = {
  t1Name: 'synthetic-periapical-t1.png',
  t1Sha256: '5f580b04d7f173522a489bda696e5c3024d70ae9cac2c90156676d0cfd963d5e',
  t2Name: 'synthetic-periapical-t2.png',
  t2Sha256: '0889dfb0de01788ebf2134fb2276dc44262f50232541780eafa6c949ac4fc147',
  t1MmPerPx: 0.1,
};

export function isVerifiedRootResorptionPair(t1Meta, t2Meta) {
  return Boolean(
    t1Meta
    && t2Meta
    && t1Meta.name === VERIFIED_PHANTOM.t1Name
    && t1Meta.sha256 === VERIFIED_PHANTOM.t1Sha256
    && t2Meta.name === VERIFIED_PHANTOM.t2Name
    && t2Meta.sha256 === VERIFIED_PHANTOM.t2Sha256,
  );
}

export function validateT1MmPerPx(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < LIMITS.t1MmPerPx.min || val > LIMITS.t1MmPerPx.max) {
    throw new Error(`t1MmPerPx must be between ${LIMITS.t1MmPerPx.min} and ${LIMITS.t1MmPerPx.max} mm/px.`);
  }
  return val;
}
