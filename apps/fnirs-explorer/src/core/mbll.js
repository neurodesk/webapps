// Modified Beer-Lambert Law (MBLL) converting dual-wavelength optical density to
// oxy-, deoxy-, and total hemoglobin concentration changes (uM).
// Matches mne.preprocessing.nirs.beer_lambert_law(ppf) * 1e6 to <= 1e-12 uM.

import {
  EXTINCTION_MAX_NM,
  EXTINCTION_MIN_NM,
  EXTINCTION_STEP_NM,
  MNE_EXTINCTION_SCALE,
  PRAHL_EXTINCTION_HBO,
  PRAHL_EXTINCTION_HBR,
} from "./extinction.js";

const MAX_CONDITION_NUMBER = 1e6;

export function interpolateExtinction(wavelengthNm) {
  if (!Number.isFinite(wavelengthNm) || wavelengthNm < EXTINCTION_MIN_NM || wavelengthNm > EXTINCTION_MAX_NM) {
    throw new Error(
      `Wavelength ${wavelengthNm} nm is outside the Prahl/OMLC hemoglobin table range [${EXTINCTION_MIN_NM}, ${EXTINCTION_MAX_NM}] nm.`
    );
  }
  const pos = (wavelengthNm - EXTINCTION_MIN_NM) / EXTINCTION_STEP_NM;
  const idx0 = Math.floor(pos);
  const idx1 = Math.min(idx0 + 1, PRAHL_EXTINCTION_HBO.length - 1);
  const frac = pos - idx0;
  const hbo = PRAHL_EXTINCTION_HBO[idx0] * (1 - frac) + PRAHL_EXTINCTION_HBO[idx1] * frac;
  const hbr = PRAHL_EXTINCTION_HBR[idx0] * (1 - frac) + PRAHL_EXTINCTION_HBR[idx1] * frac;
  return [hbo * MNE_EXTINCTION_SCALE, hbr * MNE_EXTINCTION_SCALE];
}

function conditionNumber2x2(a, b, c, d) {
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return Infinity;
  // Frobenius norm squared = s1^2 + s2^2, |det| = s1 * s2
  const frob2 = a * a + b * b + c * c + d * d;
  const disc = Math.max(0, frob2 * frob2 - 4 * det * det);
  const root = Math.sqrt(disc);
  const s1Sq = 0.5 * (frob2 + root);
  const s2Sq = 0.5 * (frob2 - root);
  if (s2Sq <= 0) return Infinity;
  return Math.sqrt(s1Sq / s2Sq);
}

export function applyBeerLambertLaw(odPairs, pairs, channelZero, { ppf = 6.0 } = {}) {
  const ppfArr = Array.isArray(ppf) ? ppf : [ppf, ppf];
  if (
    ppfArr.length !== 2 ||
    !Number.isFinite(ppfArr[0]) ||
    !Number.isFinite(ppfArr[1]) ||
    ppfArr[0] <= 0 ||
    ppfArr[1] <= 0
  ) {
    throw new Error("Partial pathlength factor (ppf) must be positive.");
  }

  const nPairs = pairs.length;
  const hbo = new Array(nPairs);
  const hbr = new Array(nPairs);
  const hbt = new Array(nPairs);

  for (let p = 0; p < nPairs; p += 1) {
    const n = odPairs[p][0].length;
    const outO = new Float64Array(n);
    const outR = new Float64Array(n);
    const outT = new Float64Array(n);
    hbo[p] = outO;
    hbr[p] = outR;
    hbt[p] = outT;

    if (channelZero[p]) continue;

    const dM = pairs[p].distanceM;
    if (!Number.isFinite(dM) || dM <= 0) {
      throw new Error(`Channel ${pairs[p].id} has non-positive source-detector distance (${dM} m).`);
    }

    const [e1O, e1R] = interpolateExtinction(pairs[p].wavelengthsNm[0]);
    const [e2O, e2R] = interpolateExtinction(pairs[p].wavelengthsNm[1]);

    // EL = abs_coef * d_m * ppf; output in uM = pinv(EL) @ OD * 1e3 (matches MNE Molar * 1e6)
    const a = e1O * dM * ppfArr[0];
    const b = e1R * dM * ppfArr[0];
    const c = e2O * dM * ppfArr[1];
    const d = e2R * dM * ppfArr[1];

    const cond = conditionNumber2x2(a, b, c, d);
    if (!Number.isFinite(cond) || cond > MAX_CONDITION_NUMBER) {
      throw new Error(
        `Ill-conditioned MBLL wavelength pair (${pairs[p].wavelengthsNm[0]} / ${pairs[p].wavelengthsNm[1]} nm, cond=${cond.toExponential(2)}).`
      );
    }

    const invDetScale = 1e3 / (a * d - b * c);
    const m00 = d * invDetScale;
    const m01 = -b * invDetScale;
    const m10 = -c * invDetScale;
    const m11 = a * invDetScale;

    const od0 = odPairs[p][0];
    const od1 = odPairs[p][1];
    for (let t = 0; t < n; t += 1) {
      const o = m00 * od0[t] + m01 * od1[t];
      const r = m10 * od0[t] + m11 * od1[t];
      outO[t] = o;
      outR[t] = r;
      outT[t] = o + r;
    }
  }

  return { hbo, hbr, hbt };
}
