// FRAP curve normalization:
// - Double normalization (Phair, Gorski & Misteli, Methods Enzymol. 375:393-414, 2004)
// - Full-scale normalization (Ellenberg et al., J. Cell Biol. 138:1193-1206, 1997; EasyFRAP-web 2018)
// - Single normalization (no reference photobleaching correction)

/**
 * Normalize raw FRAP bleach, optional reference, and optional background traces.
 *
 * @param {object} input
 * @param {Float64Array | number[]} input.timeSec Strictly increasing timestamps in seconds
 * @param {Float64Array | number[]} input.bleach Raw bleach ROI mean intensity
 * @param {Float64Array | number[] | null} [input.reference] Raw reference ROI mean intensity
 * @param {Float64Array | number[] | null} [input.background] Raw background ROI mean intensity
 * @param {number} input.bleachFrame 0-based index of first post-bleach frame (>= 1)
 * @param {"double" | "fullscale" | "single"} [input.normalization="double"]
 */
export function normalizeFrapTrace(input) {
  const { timeSec, bleach, reference = null, background = null, bleachFrame } = input;
  const requestedMode = input.normalization ?? "double";
  if (!["double", "fullscale", "single"].includes(requestedMode)) {
    throw new Error(`Unknown normalization mode "${requestedMode}"; expected "double", "fullscale", or "single".`);
  }
  const n = timeSec.length;

  if (!Number.isInteger(bleachFrame) || bleachFrame < 1 || bleachFrame >= n) {
    throw new Error(`Invalid bleach frame index ${bleachFrame} for trace of length ${n}.`);
  }

  const warnings = [];
  const hasReference = reference != null && reference.length === n;
  const hasBackground = background != null && background.length === n;

  if (!hasBackground) {
    warnings.push("No background ROI provided; intensities are assumed to be background-subtracted.");
  }

  let effectiveMode = requestedMode;
  let usedReference = false;
  if (requestedMode === "double" && !hasReference) {
    effectiveMode = "single";
    warnings.push("Double normalization requested without a reference ROI; fell back to single normalization.");
  } else if (requestedMode === "single") {
    usedReference = false;
  } else {
    usedReference = hasReference;
    if (requestedMode === "fullscale" && !hasReference) {
      warnings.push("Full-scale normalization applied without a reference ROI (no acquisition photobleaching correction).");
    }
  }

  const bCorr = new Float64Array(n);
  const rCorr = usedReference ? new Float64Array(n) : null;
  for (let i = 0; i < n; i++) {
    const bg = hasBackground ? background[i] : 0;
    bCorr[i] = bleach[i] - bg;
    if (rCorr) rCorr[i] = reference[i] - bg;
  }

  let bPre = 0;
  let rPre = 0;
  for (let i = 0; i < bleachFrame; i++) {
    bPre += bCorr[i];
    if (rCorr) rPre += rCorr[i];
  }
  bPre /= bleachFrame;
  if (rCorr) rPre /= bleachFrame;

  if (!(bPre > 0)) {
    throw new Error(`Pre-bleach background-subtracted bleach intensity must be positive (got ${bPre.toFixed(4)}).`);
  }
  if (rCorr) {
    if (!(rPre > 0)) {
      throw new Error(`Pre-bleach background-subtracted reference intensity must be positive (got ${rPre.toFixed(4)}).`);
    }
    for (let i = 0; i < n; i++) {
      if (!(rCorr[i] > 0)) {
        throw new Error(
          `Background-subtracted reference intensity became non-positive at frame ${i} (${rCorr[i].toFixed(4)}); check background ROI or switch to single normalization.`,
        );
      }
    }
  }

  // Compute base (double when reference used, else single)
  const baseNorm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const bFrac = bCorr[i] / bPre;
    baseNorm[i] = rCorr ? bFrac * (rPre / rCorr[i]) : bFrac;
  }

  const bleachLevelBase = baseNorm[bleachFrame];
  const bleachDepth = 1.0 - bleachLevelBase;
  if (bleachDepth <= 0.05) {
    throw new Error(
      `Measured bleach depth is only ${(bleachDepth * 100).toFixed(1)}% (<5%); verify bleach ROI and bleach frame index.`,
    );
  }
  if (bleachDepth < 0.15) {
    warnings.push(`Shallow bleach depth (${(bleachDepth * 100).toFixed(1)}%); kinetic parameter uncertainty will be elevated.`);
  } else if (bleachDepth > 0.95) {
    warnings.push(`Very deep bleach (${(bleachDepth * 100).toFixed(1)}%); verify that background subtraction is not clipping post-bleach intensities.`);
  }

  const normalized = new Float64Array(n);
  if (effectiveMode === "fullscale") {
    for (let i = 0; i < n; i++) {
      normalized[i] = (baseNorm[i] - bleachLevelBase) / bleachDepth;
    }
  } else {
    normalized.set(baseNorm);
  }

  // QC metrics
  let preNormMean = 0;
  for (let i = 0; i < bleachFrame; i++) preNormMean += baseNorm[i];
  preNormMean /= bleachFrame;
  let prebleachCv = null;
  if (bleachFrame >= 2 && Math.abs(preNormMean) > 1e-12) {
    let ss = 0;
    for (let i = 0; i < bleachFrame; i++) {
      const d = baseNorm[i] - preNormMean;
      ss += d * d;
    }
    prebleachCv = Math.sqrt(ss / (bleachFrame - 1)) / Math.abs(preNormMean);
    if (prebleachCv > 0.05) {
      warnings.push(`Elevated pre-bleach noise (CV = ${(prebleachCv * 100).toFixed(1)}%).`);
    }
  }

  let gapRatioInstantaneous = null;
  let gapRatio10 = null;
  let acquisitionPhotobleaching = null;
  if (rCorr) {
    gapRatioInstantaneous = rCorr[bleachFrame] / rPre;
    const nPost10 = Math.min(10, n - bleachFrame);
    let rPost10 = 0;
    for (let i = 0; i < nPost10; i++) rPost10 += rCorr[bleachFrame + i];
    rPost10 /= nPost10;
    gapRatio10 = rPost10 / rPre;
    acquisitionPhotobleaching = 1.0 - rCorr[n - 1] / rCorr[bleachFrame];
    if (gapRatioInstantaneous < 0.8) {
      warnings.push(
        `Substantial bleach-pulse fluorophore loss in reference ROI (gap ratio = ${gapRatioInstantaneous.toFixed(3)}).`,
      );
    }
    if (acquisitionPhotobleaching > 0.3) {
      warnings.push(
        `High acquisition photobleaching (${(acquisitionPhotobleaching * 100).toFixed(1)}% decay in reference ROI over post-bleach window).`,
      );
    }
  }

  return {
    requestedMode,
    effectiveMode,
    usedReference,
    usedBackground: hasBackground,
    normalized,
    baseNormalized: baseNorm,
    bleachPreMean: bPre,
    referencePreMean: rCorr ? rPre : null,
    qc: {
      bleachFrame,
      prebleachFrames: bleachFrame,
      postbleachFrames: n - bleachFrame,
      bleachDepth,
      bleachLevelBase,
      prebleachCv,
      gapRatioInstantaneous,
      gapRatio10,
      acquisitionPhotobleaching,
    },
    warnings,
  };
}
