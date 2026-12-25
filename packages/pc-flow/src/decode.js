export const PHASE_ENCODINGS = [
  "cm_s",
  "radians",
  "siemens_signed_4096",
  "siemens_signed_2048",
  "siemens_unsigned_4096",
];

/**
 * Compute deterministic order-statistic percentile on a sorted ascending array.
 * Uses floor(p * (n - 1)) so JS and Python agree identically without tie drift.
 */
export function floorPercentileSorted(sorted, fraction) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Compute tissue mask from time-averaged magnitude: magMean > magThreshFrac * P95(magMean > 0).
 */
export function buildTissueMask(magnitude, nx, ny, nt, magThreshFrac = 0.15) {
  const nPix = nx * ny;
  const magMean = new Float64Array(nPix);
  const posValues = [];
  for (let i = 0; i < nPix; i++) {
    let sum = 0;
    for (let t = 0; t < nt; t++) {
      const v = magnitude[t * nPix + i];
      if (!Number.isFinite(v)) {
        throw new Error("Magnitude series contains non-finite values.");
      }
      sum += v;
    }
    const m = sum / nt;
    magMean[i] = m;
    if (m > 0) posValues.push(m);
  }
  posValues.sort((a, b) => a - b);
  const p95 = floorPercentileSorted(posValues, 0.95);
  const magThreshold = magThreshFrac * p95;
  const tissueMask = new Uint8Array(nPix);
  let tissueCount = 0;
  for (let i = 0; i < nPix; i++) {
    if (magMean[i] > magThreshold) {
      tissueMask[i] = 1;
      tissueCount++;
    }
  }
  return { magMean, tissueMask, tissueCount, magThreshold, p95 };
}

/**
 * Convert raw phase or velocity frame data into Float64 velocity in cm/s.
 * Explicit encoding only — never guesses vendor scaling.
 */
export function decodePhaseToVelocity(rawPhase, { phaseEncoding = "cm_s", vencCmS = null } = {}) {
  if (!PHASE_ENCODINGS.includes(phaseEncoding)) {
    throw new Error(`Unsupported phase encoding "${phaseEncoding}".`);
  }
  const hasVenc = vencCmS !== null && vencCmS !== undefined && vencCmS !== "";
  const venc = hasVenc ? Number(vencCmS) : null;
  if (hasVenc && (!Number.isFinite(venc) || venc <= 0)) {
    throw new Error("VENC must be a positive number in cm/s.");
  }
  if (phaseEncoding !== "cm_s" && venc === null) {
    throw new Error(`VENC (cm/s) is required when phase encoding is "${phaseEncoding}".`);
  }

  const n = rawPhase.length;
  const out = new Float64Array(n);
  let minRaw = Infinity;
  let maxRaw = -Infinity;
  for (let i = 0; i < n; i++) {
    const val = rawPhase[i];
    if (!Number.isFinite(val)) {
      throw new Error("Phase/velocity series contains non-finite values.");
    }
    if (val < minRaw) minRaw = val;
    if (val > maxRaw) maxRaw = val;
  }

  if (phaseEncoding === "cm_s") {
    const warnings = [];
    const maxAbs = Math.max(Math.abs(minRaw), Math.abs(maxRaw));
    if (venc !== null) {
      const limit = 1.05 * venc;
      if (maxAbs > limit) {
        throw new Error(
          `Input velocity range [${minRaw.toFixed(2)}, ${maxRaw.toFixed(2)}] cm/s exceeds 1.05 × VENC (${limit.toFixed(2)} cm/s). Verify VENC and phase encoding.`
        );
      }
      if (venc > 10 && maxAbs > 0 && maxAbs <= Math.PI * 1.05) {
        warnings.push(
          `Input range [${minRaw.toFixed(2)}, ${maxRaw.toFixed(2)}] stays within ±π while VENC is ${venc} cm/s; if this series stores phase in radians rather than cm/s, select "Phase in radians (−π to +π)".`
        );
      }
    }
    for (let i = 0; i < n; i++) out[i] = rawPhase[i];
    return { velocity: out, minRaw, maxRaw, vencCmS: venc, warnings };
  }

  if (phaseEncoding === "radians") {
    const limit = Math.PI * 1.05;
    if (Math.max(Math.abs(minRaw), Math.abs(maxRaw)) > limit) {
      throw new Error(
        `Phase range [${minRaw.toFixed(3)}, ${maxRaw.toFixed(3)}] exceeds ±1.05π radians. Verify phase encoding.`
      );
    }
    const scale = venc / Math.PI;
    for (let i = 0; i < n; i++) out[i] = rawPhase[i] * scale;
    return { velocity: out, minRaw, maxRaw, vencCmS: venc };
  }

  if (phaseEncoding === "siemens_signed_4096") {
    const limit = 4096 * 1.05;
    if (Math.max(Math.abs(minRaw), Math.abs(maxRaw)) > limit) {
      throw new Error(
        `Raw phase range [${minRaw.toFixed(1)}, ${maxRaw.toFixed(1)}] exceeds ±4096 (12-bit signed). Verify phase encoding.`
      );
    }
    if (minRaw >= 0 && maxRaw > 2048) {
      throw new Error(
        `Input values [${minRaw.toFixed(1)}, ${maxRaw.toFixed(1)}] are strictly non-negative above 2048, matching unsigned 0–4095 phase rather than signed ±4096. Select "Siemens unsigned (0–4095, center 2048)" instead.`
      );
    }
    const scale = venc / 4096;
    for (let i = 0; i < n; i++) out[i] = rawPhase[i] * scale;
    return { velocity: out, minRaw, maxRaw, vencCmS: venc };
  }

  if (phaseEncoding === "siemens_signed_2048") {
    const limit = 2048 * 1.05;
    if (Math.max(Math.abs(minRaw), Math.abs(maxRaw)) > limit) {
      throw new Error(
        `Raw phase range [${minRaw.toFixed(1)}, ${maxRaw.toFixed(1)}] exceeds ±2048 (signed ±2048). Verify phase encoding.`
      );
    }
    if (minRaw >= 0 && maxRaw > 1024) {
      throw new Error(
        `Input values [${minRaw.toFixed(1)}, ${maxRaw.toFixed(1)}] are strictly non-negative above 1024; verify whether this series is unsigned or offset-centered phase.`
      );
    }
    const scale = venc / 2048;
    for (let i = 0; i < n; i++) out[i] = rawPhase[i] * scale;
    return { velocity: out, minRaw, maxRaw, vencCmS: venc };
  }

  // siemens_unsigned_4096: 0..4095 centered at 2048 -> [-VENC, +VENC)
  if (minRaw < -0.05 * 4096 || maxRaw > 4096 * 1.05) {
    throw new Error(
      `Raw phase range [${minRaw.toFixed(1)}, ${maxRaw.toFixed(1)}] is outside unsigned 12-bit [0, 4096]. Verify phase encoding.`
    );
  }
  const scale = venc / 2048;
  for (let i = 0; i < n; i++) out[i] = (rawPhase[i] - 2048) * scale;
  return { velocity: out, minRaw, maxRaw, vencCmS: venc };
}
