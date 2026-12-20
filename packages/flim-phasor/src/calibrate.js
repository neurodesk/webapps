/**
 * IRF reference calibration for TCSPC FLIM phasors using a known single-exponential standard.
 *
 * Matches phasorpy.phasor.phasor_calibrate to machine precision:
 *   z_cal = z_raw * (z_theory / z_ref)
 * where z_theory = g_th + i*s_th with g_th = 1/(1+(omega_h*tau_ref)^2), s_th = (omega_h*tau_ref)/(1+(omega_h*tau_ref)^2).
 */

import { phasorFromLifetime, phasorFromSignal1D } from "./phasor.js";

const RAD_TO_DEG = 180 / Math.PI;

export function computeCalibrationFactor(refDecay1D, { frequencyMhz, referenceLifetimeNs, harmonic = 1 }) {
  if (!Number.isFinite(referenceLifetimeNs) || referenceLifetimeNs < 0) {
    throw new Error(`Reference standard lifetime must be >= 0 ns (got ${referenceLifetimeNs} ns).`);
  }
  const measured = phasorFromSignal1D(refDecay1D, harmonic);
  if (!Number.isFinite(measured.g) || !Number.isFinite(measured.s)) {
    throw new Error("Reference IRF decay has zero total photons and cannot be calibrated.");
  }
  const refModSq = measured.g * measured.g + measured.s * measured.s;
  if (refModSq <= 1e-24) {
    throw new Error(`Reference IRF phasor magnitude at harmonic ${harmonic} is zero; cannot compute calibration factor.`);
  }

  const theory = phasorFromLifetime(referenceLifetimeNs, frequencyMhz, harmonic);
  // Complex division z_theory / z_ref
  const factorRe = (theory.g * measured.g + theory.s * measured.s) / refModSq;
  const factorIm = (theory.s * measured.g - theory.g * measured.s) / refModSq;

  const refPhi = Math.atan2(measured.s, measured.g);
  const theoryPhi = Math.atan2(theory.s, theory.g);
  let deltaPhi = theoryPhi - refPhi;
  while (deltaPhi > Math.PI) deltaPhi -= 2 * Math.PI;
  while (deltaPhi < -Math.PI) deltaPhi += 2 * Math.PI;

  const refMod = Math.sqrt(refModSq);
  const theoryMod = Math.hypot(theory.g, theory.s);

  return {
    harmonic,
    refPhotons: measured.sum,
    refG: measured.g,
    refS: measured.s,
    theoryG: theory.g,
    theoryS: theory.s,
    factorRe,
    factorIm,
    phaseShiftDeg: deltaPhi * RAD_TO_DEG,
    modFactor: theoryMod / refMod,
  };
}

export function applyCalibration(g, s, factor) {
  const n = g.length;
  const outG = new Float64Array(n);
  const outS = new Float64Array(n);
  const a = factor.factorRe;
  const b = factor.factorIm;
  for (let i = 0; i < n; i++) {
    const gr = g[i];
    const sr = s[i];
    if (Number.isFinite(gr) && Number.isFinite(sr)) {
      outG[i] = gr * a - sr * b;
      outS[i] = gr * b + sr * a;
    } else {
      outG[i] = Number.NaN;
      outS[i] = Number.NaN;
    }
  }
  return { g: outG, s: outS };
}
