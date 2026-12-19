// Quantitative MRI B1+ transmit field mapping engines:
//   - Actual Flip-Angle Imaging (AFI): Yarnykh (2007) Magn. Reson. Med. 57:192-200
//   - Double-Angle Method (DAM): Insko & Bolinger (1993) J. Magn. Reson. A 103:82-85
//   - Bloch-Siegert Shift: Sacolick et al. (2010) Magn. Reson. Med. 63:1315-1322

import { maskedGaussianSmooth3D } from "./smooth.js";
import { unwrapLaplacianCongruent3D, unwrapSunwrap, wrapPhaseDiff, wrapPhaseRad } from "./unwrap.js";

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

function checkNonNegativeMagnitude(arr, label) {
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    if (!Number.isFinite(v)) {
      throw new Error(`${label} contains non-finite intensities.`);
    }
    if (v < 0) {
      throw new Error(`${label} contains negative intensities; B1+ magnitude mapping requires non-negative magnitude images.`);
    }
  }
}

/**
 * Actual Flip-Angle Imaging (Yarnykh 2007).
 * Computes relative B1+ = actualFlipAngle / nominalFlipAngle on all valid in-domain voxels,
 * marks out-of-domain voxels (S1 <= 0, r > 1, or |cos_arg| > 1) as validity code 2, and
 * optionally applies normalized-convolution masked 3D Gaussian smoothing.
 */
export function computeB1Afi(
  s1,
  s2,
  mask,
  dims,
  spacingMm,
  { nominalFlipDeg = 60, tr1Ms = 20, tr2Ms = 100, smoothingFwhmMm = 6 } = {}
) {
  if (!Number.isFinite(nominalFlipDeg) || nominalFlipDeg < 5 || nominalFlipDeg > 175) {
    throw new Error(`AFI nominalFlipDeg (${nominalFlipDeg}) must be between 5 and 175 degrees.`);
  }
  if (!Number.isFinite(tr1Ms) || tr1Ms <= 0 || !Number.isFinite(tr2Ms) || tr2Ms <= tr1Ms) {
    throw new Error(`AFI requires TR2 (${tr2Ms} ms) > TR1 (${tr1Ms} ms) > 0.`);
  }
  if (!Number.isFinite(smoothingFwhmMm) || smoothingFwhmMm < 0) {
    throw new Error(`smoothingFwhmMm (${smoothingFwhmMm}) must be non-negative.`);
  }
  checkNonNegativeMagnitude(s1, "AFI TR1 image");
  checkNonNegativeMagnitude(s2, "AFI TR2 image");

  const n = tr2Ms / tr1Ms;
  const total = s1.length;
  const raw = new Float64Array(total);
  const validMask = new Uint8Array(total);
  const validityMask = new Uint8Array(total); // 0 = background, 1 = valid, 2 = out_of_domain

  let maskedCount = 0;
  let validCount = 0;
  let outOfDomainCount = 0;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) {
      raw[i] = NaN;
      continue;
    }
    maskedCount += 1;
    const v1 = s1[i];
    const v2 = s2[i];
    if (v1 <= 0 || v2 <= 0) {
      raw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    const r = v2 / v1;
    if (r > 1 || n - r <= 0) {
      raw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    const cosArg = (r * n - 1) / (n - r);
    if (!Number.isFinite(cosArg) || cosArg < -1 || cosArg > 1) {
      raw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    const actualDeg = Math.acos(cosArg) * RAD_TO_DEG;
    raw[i] = actualDeg / nominalFlipDeg;
    validMask[i] = 1;
    validityMask[i] = 1;
    validCount += 1;
  }

  const smoothRes = maskedGaussianSmooth3D(raw, validMask, mask, dims, spacingMm, smoothingFwhmMm);
  const warnings = [];
  if (outOfDomainCount > 0) {
    warnings.push(
      `Excluded ${outOfDomainCount} out-of-domain voxels (${((100 * outOfDomainCount) / Math.max(1, maskedCount)).toFixed(2)}% of mask where S2/S1 > 1 or |cos(α)| > 1) from raw AFI statistics.`
    );
  }
  if (smoothingFwhmMm > 0 && smoothRes.filledCount > validCount) {
    warnings.push(
      `Masked Gaussian smoothing (${smoothingFwhmMm} mm FWHM) interpolated ${smoothRes.filledCount - validCount} out-of-domain in-mask voxels from valid neighbors; use usable_mask to restrict strictly to measured raw voxels.`
    );
  }

  return {
    b1Raw: raw,
    b1Relative: smoothRes.data,
    usableMask: validMask,
    validityMask,
    maskedCount,
    validCount,
    outOfDomainCount,
    smoothedFilledCount: smoothRes.filledCount,
    trRatio: n,
    warnings,
  };
}

/**
 * Double-Angle Method (Insko & Bolinger 1993).
 * Magnitude-only DAM requires nominalFlipDeg in [10, 85] (max measurable relative B1+ = 90 / nominalFlipDeg)
 * and assumes long repetition time (TR >= 5 * T1) so T1 saturation bias is negligible.
 */
export function computeB1Dam(
  sAlpha,
  s2Alpha,
  mask,
  dims,
  spacingMm,
  { nominalFlipDeg = 60, smoothingFwhmMm = 6 } = {}
) {
  if (!Number.isFinite(nominalFlipDeg) || nominalFlipDeg < 10 || nominalFlipDeg > 85) {
    throw new Error(`DAM nominalFlipDeg (${nominalFlipDeg}) must be between 10 and 85 degrees.`);
  }
  if (!Number.isFinite(smoothingFwhmMm) || smoothingFwhmMm < 0) {
    throw new Error(`smoothingFwhmMm (${smoothingFwhmMm}) must be non-negative.`);
  }
  checkNonNegativeMagnitude(sAlpha, "DAM alpha image");
  checkNonNegativeMagnitude(s2Alpha, "DAM 2*alpha image");

  const alphaRad = nominalFlipDeg * DEG_TO_RAD;
  const maxMeasurableB1 = 90 / nominalFlipDeg;
  const total = sAlpha.length;
  const raw = new Float64Array(total);
  const validMask = new Uint8Array(total);
  const validityMask = new Uint8Array(total);

  let maskedCount = 0;
  let validCount = 0;
  let outOfDomainCount = 0;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) {
      raw[i] = NaN;
      continue;
    }
    maskedCount += 1;
    const v1 = sAlpha[i];
    const v2 = s2Alpha[i];
    if (v1 <= 0 || v2 <= 0) {
      raw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    const q = v2 / (2 * v1);
    if (!Number.isFinite(q) || q < -1 || q > 1) {
      raw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    raw[i] = Math.acos(q) / alphaRad;
    validMask[i] = 1;
    validityMask[i] = 1;
    validCount += 1;
  }

  const smoothRes = maskedGaussianSmooth3D(raw, validMask, mask, dims, spacingMm, smoothingFwhmMm);
  const warnings = [
    `Magnitude DAM at α=${nominalFlipDeg}° caps unambiguous relative B1+ at ${maxMeasurableB1.toFixed(2)} and assumes TR ≥ 5·T1 (long-T1 CSF regions can show T1 bias).`,
  ];
  if (outOfDomainCount > 0) {
    warnings.push(
      `Excluded ${outOfDomainCount} out-of-domain voxels (${((100 * outOfDomainCount) / Math.max(1, maskedCount)).toFixed(2)}% of mask where |S(2α)/(2·S(α))| > 1) from raw DAM statistics.`
    );
  }
  if (smoothingFwhmMm > 0 && smoothRes.filledCount > validCount) {
    warnings.push(
      `Masked Gaussian smoothing (${smoothingFwhmMm} mm FWHM) interpolated ${smoothRes.filledCount - validCount} out-of-domain in-mask voxels from valid neighbors.`
    );
  }

  return {
    b1Raw: raw,
    b1Relative: smoothRes.data,
    usableMask: validMask,
    validityMask,
    maskedCount,
    validCount,
    outOfDomainCount,
    smoothedFilledCount: smoothRes.filledCount,
    maxMeasurableB1,
    warnings,
  };
}

/**
 * Bloch-Siegert Shift B1+ Mapping (Sacolick et al. 2010, MRM 63:1315-1322).
 * Formula for symmetric ±ω_RF detunings with single-pulse K_BS (rad / uT^2):
 *   Delta_phi_BS = 2 * K_BS * B1_peak^2  =>  B1_peak (uT) = sqrt(Delta_phi_signed / (2 * K_BS))
 * Note: to convert K_BS from rad/G^2 (as in Sacolick Table 1, e.g. 74.01 rad/G^2) to rad/uT^2, divide by 10,000.
 */
export function computeB1BlochSiegert(
  phasePrimaryRad,
  phaseSecondaryRad,
  magnitude,
  mask,
  dims,
  spacingMm,
  {
    bsPhaseInput = "pair",
    bsPolarity = "positive",
    bsConstantRadPerUt2 = 0.007401,
    nominalB1Ut = 0,
    unwrapMethod = "none",
    smoothingFwhmMm = 0,
  } = {}
) {
  if (bsPhaseInput !== "pair" && bsPhaseInput !== "difference") {
    throw new Error(`Unsupported bsPhaseInput '${bsPhaseInput}'. Expected 'pair' or 'difference'.`);
  }
  if (bsPhaseInput === "pair" && !phaseSecondaryRad) {
    throw new Error("Bloch-Siegert 'pair' mode requires both +ω and -ω phase images (or a 4D pair). Switch to 'difference' if supplying a pre-subtracted Δφ map.");
  }
  if (bsPhaseInput === "difference" && phaseSecondaryRad) {
    throw new Error("Bloch-Siegert 'difference' mode expects a single Δφ map; clear the secondary phase image or switch to 'pair'.");
  }
  if (bsPolarity !== "positive" && bsPolarity !== "negative") {
    throw new Error(`Unsupported bsPolarity '${bsPolarity}'. Expected 'positive' or 'negative'.`);
  }
  if (!Number.isFinite(bsConstantRadPerUt2) || bsConstantRadPerUt2 <= 0) {
    throw new Error(`Bloch-Siegert constant K_BS (${bsConstantRadPerUt2} rad/µT²) must be strictly positive.`);
  }
  if (!Number.isFinite(nominalB1Ut) || nominalB1Ut < 0) {
    throw new Error(`nominalB1Ut (${nominalB1Ut} µT) must be >= 0 (0 disables relative B1+ scaling).`);
  }
  if (unwrapMethod === "laplacian") {
    throw new Error(
      "Raw Laplacian unwrapping removes absolute DC phase offset and is invalid for Bloch-Siegert B1+ magnitude. Use 'none', 'laplacian_congruent', or 'sunwrap'."
    );
  }
  if (unwrapMethod !== "none" && unwrapMethod !== "laplacian_congruent" && unwrapMethod !== "sunwrap") {
    throw new Error(`Unsupported unwrapMethod '${unwrapMethod}' for Bloch-Siegert.`);
  }
  if (unwrapMethod === "sunwrap" && !magnitude) {
    throw new Error("Magnitude-sorted unwrapping ('sunwrap') requires a magnitude image.");
  }
  if (!Number.isFinite(smoothingFwhmMm) || smoothingFwhmMm < 0) {
    throw new Error(`smoothingFwhmMm (${smoothingFwhmMm}) must be non-negative.`);
  }

  const total = phasePrimaryRad.length;
  const deltaPhiWrapped = new Float64Array(total);
  const sign = bsPolarity === "negative" ? -1 : 1;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) continue;
    const rawDiff =
      bsPhaseInput === "pair"
        ? wrapPhaseDiff(phasePrimaryRad[i], phaseSecondaryRad[i])
        : wrapPhaseRad(phasePrimaryRad[i]);
    deltaPhiWrapped[i] = sign * rawDiff;
  }

  let deltaPhi = deltaPhiWrapped;
  const warnings = [];
  if (unwrapMethod === "laplacian_congruent") {
    const res = unwrapLaplacianCongruent3D(deltaPhiWrapped, mask, dims);
    deltaPhi = res.unwrapped;
    if (res.wrappedCount > 0) {
      warnings.push(
        `Applied circular-DC-aligned 2π-congruent Laplacian unwrapping (${res.wrappedCount} wrapped voxels). Uniform global wraps > π cannot be uniquely determined from spatial continuity alone.`
      );
    }
    if (res.maskedCount > 0 && res.nearBranchCount / res.maskedCount > 0.05) {
      warnings.push(
        `${((100 * res.nearBranchCount) / res.maskedCount).toFixed(1)}% of masked voxels had congruent-Laplacian residuals near ±π; consider 'sunwrap' with a magnitude image.`
      );
    }
  } else if (unwrapMethod === "sunwrap") {
    deltaPhi = unwrapSunwrap(deltaPhiWrapped, magnitude, dims, { mask });
    warnings.push(
      "Applied magnitude-sorted multi-clustering unwrapping. Uniform global wraps > π cannot be uniquely determined from spatial continuity alone."
    );
  }

  const b1PeakRaw = new Float64Array(total);
  const validMask = new Uint8Array(total);
  const validityMask = new Uint8Array(total);
  const denom = 2 * bsConstantRadPerUt2;

  let maskedCount = 0;
  let validCount = 0;
  let outOfDomainCount = 0;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) {
      b1PeakRaw[i] = NaN;
      continue;
    }
    maskedCount += 1;
    const dphi = deltaPhi[i];
    if (!Number.isFinite(dphi) || dphi < 0) {
      b1PeakRaw[i] = NaN;
      validityMask[i] = 2;
      outOfDomainCount += 1;
      continue;
    }
    b1PeakRaw[i] = Math.sqrt(dphi / denom);
    validMask[i] = 1;
    validityMask[i] = 1;
    validCount += 1;
  }

  if (outOfDomainCount > 0) {
    warnings.push(
      `Excluded ${outOfDomainCount} out-of-domain voxels (${((100 * outOfDomainCount) / Math.max(1, maskedCount)).toFixed(2)}% of mask with negative signed Bloch-Siegert phase shift or invalid/zero magnitude); verify polarity and ±ω order.`
    );
  }

  const smoothPeak = maskedGaussianSmooth3D(b1PeakRaw, validMask, mask, dims, spacingMm, smoothingFwhmMm);
  let b1Relative = null;
  let b1RawRelative = null;
  if (nominalB1Ut > 0) {
    b1Relative = new Float64Array(total);
    b1RawRelative = new Float64Array(total);
    for (let i = 0; i < total; i += 1) {
      b1Relative[i] = Number.isFinite(smoothPeak.data[i]) ? smoothPeak.data[i] / nominalB1Ut : NaN;
      b1RawRelative[i] = Number.isFinite(b1PeakRaw[i]) ? b1PeakRaw[i] / nominalB1Ut : NaN;
    }
  } else {
    warnings.push("nominalB1Ut is 0; outputting calibrated peak B1+ (µT) only. Enter nominal peak B1+ (µT) > 0 to also export relative B1+.");
  }

  return {
    b1PeakRaw,
    b1PeakUt: smoothPeak.data,
    b1Raw: b1RawRelative,
    b1Relative,
    usableMask: validMask,
    validityMask,
    maskedCount,
    validCount,
    outOfDomainCount,
    smoothedFilledCount: smoothPeak.filledCount,
    warnings,
  };
}
