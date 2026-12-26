// Dual-Echo Gradient-Echo B0 Field Mapping engine.
// Convention: Delta_f0 (Hz) = (phi(TE2) - phi(TE1)) / (2 * pi * deltaTE_seconds)
//             Delta_ppm     = Delta_f0 / (GAMMA_PROTON_MHZ_PER_T * fieldStrengthT)
//
// References:
//   - Jezzard & Balaban (1995) Magn. Reson. Med. 34:65-73
//   - Schofield & Zhu (2003) Opt. Lett. 28:1194-1196; Bouwman (2014) discrete Laplacian
//   - Maier et al. (2015) Magn. Reson. Med. 73:1662-1668 (sunwrap)

import { maskedGaussianSmooth3D } from "./smooth.js";
import { unwrapLaplacian3D, unwrapLaplacianCongruent3D, unwrapSunwrap, wrapPhaseDiff, wrapPhaseRad } from "./unwrap.js";

export const GAMMA_PROTON_MHZ_PER_T = 42.577478518; // CODATA 2018 1H gyromagnetic ratio / (2*pi)

/**
 * Jointly resolve phase unit encoding across one or more phase volumes under phaseUnits='auto'.
 * Only accepts ranges unambiguously matching radians or full 12-bit Siemens signed/unsigned scaling;
 * rejects ambiguous ranges (e.g. degrees [-180, 180], milliradians, Hz, or partial integer ranges).
 */
export function detectPhaseUnits(volumeArrays, phaseUnits = "auto") {
  let min = Infinity;
  let max = -Infinity;
  for (const values of volumeArrays) {
    if (!values) continue;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (!Number.isFinite(v)) {
        throw new Error("Phase volume contains non-finite intensities.");
      }
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }

  let resolved = phaseUnits;
  let note = null;
  if (phaseUnits === "auto") {
    const span = max - min;
    if (min >= -2 * Math.PI - 0.01 && max <= 2 * Math.PI + 0.01) {
      resolved = "radians";
    } else if (min >= -4100 && max <= 4100 && min < -3500 && max > 3500 && span > 7000) {
      resolved = "siemens_signed";
      note = "Auto-detected Siemens signed 12-bit phase range [-4096..4094]; scaled by π/4096 to radians.";
    } else if (min >= -1 && max <= 4100 && min < 500 && max > 3500 && span > 3500) {
      resolved = "siemens_unsigned";
      note = "Auto-detected Siemens unsigned 12-bit phase range [0..4095]; scaled by (x − 2048)·π/2048 to radians.";
    } else {
      throw new Error(
        `Ambiguous phase range [${min.toFixed(2)}, ${max.toFixed(2)}]; select explicit phaseUnits ('radians', 'siemens_signed', or 'siemens_unsigned') or rescale to radians.`
      );
    }
  } else if (phaseUnits === "siemens_unsigned") {
    if (min >= -2 * Math.PI - 0.01 && max <= 2 * Math.PI + 0.01) {
      throw new Error(
        `Phase range [${min.toFixed(2)}, ${max.toFixed(2)}] lies within ±2π and looks like radians rather than Siemens unsigned 12-bit [0, 4095]. Select "Radians" or "Auto".`
      );
    }
    if (min < -50 || max > 4200) {
      throw new Error(
        `Phase range [${min.toFixed(1)}, ${max.toFixed(1)}] is outside Siemens unsigned 12-bit [0, 4095]. Select "Siemens signed (-4096 to 4094)", "Radians", or "Auto".`
      );
    }
  } else if (phaseUnits === "siemens_signed") {
    if (min >= -2 * Math.PI - 0.01 && max <= 2 * Math.PI + 0.01 && (min !== 0 || max !== 0)) {
      throw new Error(
        `Phase range [${min.toFixed(2)}, ${max.toFixed(2)}] lies within ±2π and looks like radians rather than Siemens signed 12-bit [-4096, 4094]. Select "Radians" or "Auto".`
      );
    }
    if (min < -4200 || max > 4200) {
      throw new Error(
        `Phase range [${min.toFixed(1)}, ${max.toFixed(1)}] is outside Siemens signed 12-bit [-4096, 4094]. Verify phase units.`
      );
    }
  } else if (phaseUnits === "radians") {
    if (min < -100 || max > 100) {
      throw new Error(
        `Phase range [${min.toFixed(1)}, ${max.toFixed(1)}] is far outside radians (±2π). Select Siemens 12-bit phase units or "Auto".`
      );
    }
  }
  return { resolvedPhaseUnits: resolved, note, minRaw: min, maxRaw: max };
}

/**
 * Convert scaled NIfTI phase intensities to radians.
 * Rejects ambiguous numerical ranges under phaseUnits='auto' rather than silently guessing.
 */
export function convertPhaseToRadians(values, phaseUnits = "auto") {
  const { resolvedPhaseUnits: resolved, note, minRaw: min, maxRaw: max } = detectPhaseUnits([values], phaseUnits);
  const n = values.length;
  const out = new Float64Array(n);
  if (resolved === "radians") {
    for (let i = 0; i < n; i += 1) out[i] = values[i];
  } else if (resolved === "siemens_signed") {
    const k = Math.PI / 4096;
    for (let i = 0; i < n; i += 1) out[i] = values[i] * k;
  } else if (resolved === "siemens_unsigned") {
    const k = Math.PI / 2048;
    for (let i = 0; i < n; i += 1) out[i] = (values[i] - 2048) * k;
  } else {
    throw new Error(`Unsupported phaseUnits '${phaseUnits}'. Expected 'auto', 'radians', 'siemens_signed', or 'siemens_unsigned'.`);
  }

  return { radians: out, resolvedPhaseUnits: resolved, note, minRaw: min, maxRaw: max };
}

/**
 * Compute unwrapped Dual-Echo B0 field map in Hz and ppm.
 * Supports:
 *   - Pre-subtracted phase-difference map (phase2Rad = null)
 *   - Two separate echo phase maps (phase1Rad, phase2Rad), using either:
 *       * separate-echo sunwrap when unwrapMethod='sunwrap' and two echo magnitudes are available
 *         (exact parity with qMRLab b0_dem.fit() on 2D/3D dual-echo data), OR
 *       * exact wrapped Hermitian phase difference Delta_phi = wrap(phase2 - phase1) followed by
 *         the selected unwrapping method.
 */
export function computeB0DualEcho(
  phase1Rad,
  phase2Rad,
  magnitude1,
  magnitude2,
  mask,
  dims,
  spacingMm,
  {
    deltaTeMs = 2.46,
    fieldStrengthT = 3.0,
    unwrapMethod = "laplacian_congruent",
    separateEchoUnwrap = false,
    smoothingFwhmMm = 0,
  } = {}
) {
  if (!Number.isFinite(deltaTeMs) || deltaTeMs <= 0) {
    throw new Error(`B0 mapping requires deltaTeMs (${deltaTeMs} ms) > 0.`);
  }
  if (!Number.isFinite(fieldStrengthT) || fieldStrengthT <= 0) {
    throw new Error(`fieldStrengthT (${fieldStrengthT} T) must be > 0.`);
  }
  if (!Number.isFinite(smoothingFwhmMm) || smoothingFwhmMm < 0) {
    throw new Error(`smoothingFwhmMm (${smoothingFwhmMm}) must be non-negative.`);
  }
  if (
    unwrapMethod !== "laplacian_congruent" &&
    unwrapMethod !== "laplacian" &&
    unwrapMethod !== "sunwrap" &&
    unwrapMethod !== "none"
  ) {
    throw new Error(
      `Unsupported unwrapMethod '${unwrapMethod}'. Expected 'laplacian_congruent', 'laplacian', 'sunwrap', or 'none'.`
    );
  }
  if (unwrapMethod === "sunwrap" && !magnitude1) {
    throw new Error("Magnitude-sorted unwrapping ('sunwrap') requires a magnitude image.");
  }

  const total = phase1Rad.length;
  const deltaTeSec = deltaTeMs * 1e-3;
  const radToHz = 1 / (2 * Math.PI * deltaTeSec);
  const hzToPpm = 1 / (GAMMA_PROTON_MHZ_PER_T * fieldStrengthT);

  const warnings = [];
  let unwrappedRad;
  let wrappedVoxelCount = 0;

  if (phase2Rad && separateEchoUnwrap && unwrapMethod === "sunwrap") {
    // Exact qMRLab b0_dem.fit() separate-echo workflow: unwrap echo 1 and echo 2 independently, then subtract
    const uw1 = unwrapSunwrap(phase1Rad, magnitude1, dims, { mask: null });
    const uw2 = unwrapSunwrap(phase2Rad, magnitude2 ?? magnitude1, dims, { mask: null });
    unwrappedRad = new Float64Array(total);
    for (let i = 0; i < total; i += 1) {
      unwrappedRad[i] = mask[i] ? uw2[i] - uw1[i] : NaN;
    }
  } else {
    const dphi = new Float64Array(total);
    if (phase2Rad) {
      for (let i = 0; i < total; i += 1) {
        dphi[i] = wrapPhaseDiff(phase2Rad[i], phase1Rad[i]);
      }
    } else {
      for (let i = 0; i < total; i += 1) {
        dphi[i] = wrapPhaseRad(phase1Rad[i]);
      }
    }

    if (unwrapMethod === "laplacian_congruent") {
      const res = unwrapLaplacianCongruent3D(dphi, mask, dims);
      unwrappedRad = res.unwrapped;
      wrappedVoxelCount = res.wrappedCount;
      if (res.maskedCount > 0 && res.nearBranchCount / res.maskedCount > 0.05) {
        warnings.push(
          `${((100 * res.nearBranchCount) / res.maskedCount).toFixed(1)}% of masked voxels had congruent-Laplacian residuals near ±π; consider 'sunwrap' with a magnitude image for steep multi-wrap fields.`
        );
      }
    } else if (unwrapMethod === "laplacian") {
      unwrappedRad = unwrapLaplacian3D(dphi, mask, dims);
      warnings.push(
        "Raw discrete Laplacian unwrapping forces zero mean over the padded crop (relative B0 map matching qMRLab laplacianUnwrap); use 'laplacian_congruent' or 'sunwrap' to preserve absolute B0 off-resonance."
      );
    } else if (unwrapMethod === "sunwrap") {
      unwrappedRad = unwrapSunwrap(dphi, magnitude1, dims, { mask });
    } else {
      unwrappedRad = dphi;
    }
  }

  const b0HzRaw = new Float64Array(total);
  const validMask = new Uint8Array(total);
  const validityMask = new Uint8Array(total);
  let maskedCount = 0;
  let validCount = 0;

  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) {
      b0HzRaw[i] = NaN;
      continue;
    }
    maskedCount += 1;
    const rad = unwrappedRad[i];
    if (!Number.isFinite(rad)) {
      b0HzRaw[i] = NaN;
      validityMask[i] = 2;
      continue;
    }
    b0HzRaw[i] = rad * radToHz;
    validMask[i] = 1;
    validityMask[i] = 1;
    validCount += 1;
  }

  const outOfDomainCount = maskedCount - validCount;
  if (outOfDomainCount > 0 && unwrapMethod === "sunwrap") {
    warnings.push(
      `Excluded ${outOfDomainCount} masked voxels with zero or invalid magnitude from sunwrap phase unwrapping.`
    );
  }

  const smoothRes = maskedGaussianSmooth3D(b0HzRaw, validMask, mask, dims, spacingMm, smoothingFwhmMm);
  const b0Hz = smoothRes.data;
  const b0Ppm = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    b0Ppm[i] = Number.isFinite(b0Hz[i]) ? b0Hz[i] * hzToPpm : NaN;
  }

  return {
    b0HzRaw,
    b0Hz,
    b0Ppm,
    unwrappedPhaseRad: unwrappedRad,
    usableMask: validMask,
    validityMask,
    maskedCount,
    validCount,
    outOfDomainCount,
    wrappedVoxelCount,
    warnings,
  };
}
