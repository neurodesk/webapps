/**
 * Apparent phase/modulation lifetimes, normal lifetime, and physical QC diagnostics.
 *
 * Physical domain separation:
 *   - Universal semicircle (single/multi-exponential mixture domain): s >= 0 and g^2 + s^2 <= g
 *   - Unit modulation disk (tau_mod real domain): 0 < g^2 + s^2 <= 1
 *   - Positive phase domain (tau_phi >= 0): g > 0 and s >= 0
 */

import { angularFrequencyRadPerNs } from "./phasor.js";

export function phasorToNormalLifetime(g, s, frequencyMhz, harmonic = 1) {
  if (!Number.isFinite(g) || !Number.isFinite(s) || s <= 0) {
    return Number.NaN;
  }
  const omega = angularFrequencyRadPerNs(frequencyMhz, harmonic);
  const angle = Math.atan2(s, g - 0.5);
  return Math.tan(0.5 * angle) / omega;
}

export function computeLifetimeMaps(
  g,
  s,
  intensity,
  { frequencyMhz, harmonic = 1, intensityMin = 0, intensityMax = Infinity } = {},
) {
  const omega = angularFrequencyRadPerNs(frequencyMhz, harmonic);
  const invOmega = 1 / omega;
  const n = intensity.length;

  const validMask = new Uint8Array(n);
  const tauPhi = new Float64Array(n);
  const tauMod = new Float64Array(n);
  const tauNorm = new Float64Array(n);
  const deltaTau = new Float64Array(n);
  tauPhi.fill(Number.NaN);
  tauMod.fill(Number.NaN);
  tauNorm.fill(Number.NaN);
  deltaTau.fill(Number.NaN);

  let validCount = 0;
  let outsideSemicircleCount = 0;
  let outsideUnitDiskCount = 0;
  let nonPositivePhaseCount = 0;
  let bothFiniteCount = 0;

  const minI = Number.isFinite(intensityMin) ? intensityMin : 0;
  const maxI = Number.isFinite(intensityMax) ? intensityMax : Infinity;

  for (let i = 0; i < n; i++) {
    const inten = intensity[i];
    const gv = g[i];
    const sv = s[i];
    if (
      !Number.isFinite(inten) ||
      inten < minI ||
      inten > maxI ||
      !Number.isFinite(gv) ||
      !Number.isFinite(sv)
    ) {
      continue;
    }

    validMask[i] = 1;
    validCount++;

    const modSq = gv * gv + sv * sv;
    // Universal semicircle: (g - 0.5)^2 + s^2 <= 0.25 <=> g^2 + s^2 <= g, with s >= 0
    if (sv < 0 || modSq > gv + 1e-12) {
      outsideSemicircleCount++;
    }

    let tp = Number.NaN;
    if (gv > 0 && sv >= 0) {
      tp = (sv / gv) * invOmega;
      tauPhi[i] = tp;
    } else {
      nonPositivePhaseCount++;
    }

    let tm = Number.NaN;
    if (modSq > 0 && modSq <= 1) {
      tm = Math.sqrt(Math.max(0, 1 / modSq - 1)) * invOmega;
      tauMod[i] = tm;
    } else if (modSq > 1) {
      outsideUnitDiskCount++;
    }

    if (sv > 0) {
      tauNorm[i] = Math.tan(0.5 * Math.atan2(sv, gv - 0.5)) * invOmega;
    }

    if (Number.isFinite(tp) && Number.isFinite(tm)) {
      deltaTau[i] = tm - tp;
      bothFiniteCount++;
    }
  }

  return {
    validMask,
    validCount,
    tauPhi,
    tauMod,
    tauNorm,
    deltaTau,
    qc: {
      totalPixels: n,
      validPixels: validCount,
      outsideSemicircleCount,
      outsideSemicircleFraction: validCount > 0 ? outsideSemicircleCount / validCount : 0,
      outsideUnitDiskCount,
      outsideUnitDiskFraction: validCount > 0 ? outsideUnitDiskCount / validCount : 0,
      nonPositivePhaseCount,
      bothFiniteCount,
    },
  };
}
