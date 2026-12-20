/**
 * Phasor-based FRET donor quenching trajectory and nearest-neighbor FRET efficiency mapping.
 *
 * Matches phasorpy.phasor.phasor_from_fret_donor and phasor_nearest_neighbor:
 *   tau_DA(E) = tau_D * (1 - E)
 *   w_q = f_fret * (1 - E), w_u = 1 - f_fret, w_b = f_bg, D = w_q + w_u + w_b
 *   z(E) = (w_q * z_DA + w_u * z_D + w_b * z_bg) / D   (with exact limit (1, 0) when D == 0)
 */

import { phasorFromLifetime } from "./phasor.js";
import { phasorToNormalLifetime } from "./lifetime.js";

export function computeFretTrajectory({
  frequencyMhz,
  harmonic = 1,
  donorLifetimeNs = null,
  donorG = 0.72,
  donorS = 0.45,
  donorFretting = 1.0,
  donorBackground = 0.0,
  backgroundG = 0.0,
  backgroundS = 0.0,
  steps = 1001,
} = {}) {
  if (!Number.isFinite(donorFretting) || donorFretting <= 0 || donorFretting > 1) {
    throw new Error(`Fretting donor fraction must be in (0, 1] (got ${donorFretting}).`);
  }
  if (!Number.isFinite(donorBackground) || donorBackground < 0 || donorBackground >= 10) {
    throw new Error(`Background photon ratio must be >= 0 and < 10 (got ${donorBackground}).`);
  }
  if (!Number.isFinite(backgroundG) || backgroundG < -0.5 || backgroundG > 1.5) {
    throw new Error(`Background phasor g must be in [-0.5, 1.5] (got ${backgroundG}).`);
  }
  if (!Number.isFinite(backgroundS) || backgroundS < -0.5 || backgroundS > 1.0) {
    throw new Error(`Background phasor s must be in [-0.5, 1.0] (got ${backgroundS}).`);
  }
  if (!Number.isInteger(steps) || steps < 11) {
    throw new Error(`FRET trajectory requires at least 11 sample steps (got ${steps}).`);
  }

  const warnings = [];
  let tauD;
  const hasExplicitTau =
    donorLifetimeNs != null &&
    (typeof donorLifetimeNs !== "string" || donorLifetimeNs.trim() !== "");
  if (hasExplicitTau) {
    tauD = Number(donorLifetimeNs);
    if (!Number.isFinite(tauD) || tauD <= 0) {
      throw new Error(`Explicit donor lifetime must be a finite positive number (got "${donorLifetimeNs}").`);
    }
  } else {
    if (!Number.isFinite(donorG) || donorG < -0.5 || donorG > 1.5 || !Number.isFinite(donorS) || donorS <= 0 || donorS > 1.0) {
      throw new Error(`Donor phasor coordinates must have g in [-0.5, 1.5] and s in (0, 1.0] (got g=${donorG}, s=${donorS}).`);
    }
    tauD = phasorToNormalLifetime(donorG, donorS, frequencyMhz, harmonic);
    if (!Number.isFinite(tauD) || tauD <= 0) {
      throw new Error("Could not derive a positive donor lifetime from (donorG, donorS).");
    }
  }

  if (harmonic > 1) {
    warnings.push(
      `FRET trajectory is evaluated at harmonic ${harmonic}; verify donor lifetime (${tauD.toFixed(3)} ns) and background coordinates match harmonic ${harmonic}.`,
    );
  }
  if (donorFretting < 1 && donorBackground === 0) {
    warnings.push(
      "With partial donor fretting (f_fret < 1) and zero background (f_bg = 0), E = 0 and E = 1 map to the same phasor coordinate; nearest-neighbor efficiency is not uniquely identifiable near the endpoints.",
    );
  }

  const zD = phasorFromLifetime(tauD, frequencyMhz, harmonic);
  const efficiency = new Float64Array(steps);
  const g = new Float64Array(steps);
  const s = new Float64Array(steps);

  const wU = 1 - donorFretting;
  const wB = donorBackground;

  for (let i = 0; i < steps; i++) {
    const eff = i / (steps - 1);
    efficiency[i] = eff;
    const wQ = donorFretting * (1 - eff);
    const denom = wQ + wU + wB;
    if (denom <= 0) {
      // Exact analytic limit as E -> 1 for f_fret = 1, f_bg = 0 (matches phasorpy.phasor_from_fret_donor)
      g[i] = 1;
      s[i] = 0;
    } else {
      const zDa = phasorFromLifetime(tauD * (1 - eff), frequencyMhz, harmonic);
      g[i] = (wQ * zDa.g + wU * zD.g + wB * backgroundG) / denom;
      s[i] = (wQ * zDa.s + wU * zD.s + wB * backgroundS) / denom;
    }
  }

  return {
    donorLifetimeNs: tauD,
    donorG: zD.g,
    donorS: zD.s,
    inputDonorG: donorLifetimeNs != null && donorLifetimeNs !== "" ? zD.g : donorG,
    inputDonorS: donorLifetimeNs != null && donorLifetimeNs !== "" ? zD.s : donorS,
    donorFretting,
    donorBackground,
    backgroundG,
    backgroundS,
    efficiency,
    g,
    s,
    warnings,
  };
}

export function mapFretEfficiency(g, s, validMask, trajectory, { maxDist = 0.05 } = {}) {
  if (maxDist != null && (!Number.isFinite(maxDist) || maxDist <= 0)) {
    throw new Error(`FRET max distance must be positive (got ${maxDist}).`);
  }
  const n = g.length;
  const effMap = new Float64Array(n);
  effMap.fill(Number.NaN);

  const maxDistSq = maxDist != null ? maxDist * maxDist : Infinity;
  const trajG = trajectory.g;
  const trajS = trajectory.s;
  const trajE = trajectory.efficiency;
  const m = trajE.length;
  let mappedCount = 0;

  for (let i = 0; i < n; i++) {
    if (!validMask[i]) continue;
    const gv = g[i];
    const sv = s[i];
    if (!Number.isFinite(gv) || !Number.isFinite(sv)) continue;

    let bestDistSq = Infinity;
    let bestIdx = -1;
    for (let j = 0; j < m; j++) {
      const dg = gv - trajG[j];
      const ds = sv - trajS[j];
      const d2 = dg * dg + ds * ds;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0 && bestDistSq <= maxDistSq) {
      effMap[i] = trajE[bestIdx];
      mappedCount++;
    }
  }

  return { efficiencyMap: effMap, mappedCount };
}
