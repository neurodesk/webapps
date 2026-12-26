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

export function createResorptionSession({ onClearResults = () => {} } = {}) {
  let t1Landmarks = {};
  let t2Landmarks = {};
  let lastRun = null;

  function clearResults() {
    lastRun = null;
    onClearResults();
  }

  return {
    get t1Landmarks() {
      return t1Landmarks;
    },
    set t1Landmarks(next) {
      t1Landmarks = next;
    },
    get t2Landmarks() {
      return t2Landmarks;
    },
    set t2Landmarks(next) {
      t2Landmarks = next;
    },
    get lastRun() {
      return lastRun;
    },
    set lastRun(next) {
      lastRun = next;
    },
    clearResults,
    placePoint(slot, toothId, role, point) {
      clearResults();
      const target = slot === 't1' ? t1Landmarks : t2Landmarks;
      if (!target[toothId]) target[toothId] = {};
      target[toothId][role] = {
        x: Number(point.x.toFixed(2)),
        y: Number(point.y.toFixed(2)),
      };
    },
    clearLandmarks() {
      t1Landmarks = {};
      t2Landmarks = {};
      clearResults();
    },
    handleScaleChange() {
      clearResults();
    },
    executeValidatedRun({ hasInputs, rawScale, beginProgress, run, onError }) {
      clearResults();
      beginProgress?.();
      try {
        if (!hasInputs) {
          throw new Error('Load both baseline T1 and follow-up T2 radiographs first.');
        }
        const t1MmPerPx = validateT1MmPerPx(rawScale);
        return run(t1MmPerPx);
      } catch (err) {
        clearResults();
        onError?.(err);
        throw err;
      }
    },
  };
}
