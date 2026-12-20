/**
 * End-to-end FLIM harmonic phasor analysis orchestrator.
 *
 * Pinned pipeline order:
 *   1. Decode / DFT harmonic phasors (TCSPC stack or pre-referenced SimFCS .ref/.r64)
 *   2. IRF calibration (TCSPC only, when paired reference decay is provided)
 *   3. Exact NaN-aware nearest-edge spatial median filter (applied BEFORE intensity thresholding)
 *   4. Intensity thresholding + apparent (tau_phi, tau_mod), normal (tau_N), deltaTau & QC diagnostics
 *   5. Optional FRET donor quenching trajectory + nearest-neighbor efficiency E mapping
 *   6. Circular phasor-ROI cursor back-projection + CSV / JSON summaries
 */

import { phasorFromTcspcStack } from "./phasor.js";
import { computeCalibrationFactor, applyCalibration } from "./calibrate.js";
import { medianFilterPhasor } from "./filter.js";
import { computeLifetimeMaps } from "./lifetime.js";
import { computeFretTrajectory, mapFretEfficiency } from "./fret.js";
import { evaluateCursors, summarizeValues } from "./cursors.js";

function fmtCsvNum(v) {
  if (v == null || !Number.isFinite(v)) return "";
  if (v === 0) return "0";
  const av = Math.abs(v);
  if (av < 1e-3 || av >= 1e7) return v.toPrecision(6);
  return Number(v.toFixed(6)).toString();
}

function csvEscape(s) {
  const str = String(s ?? "");
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function buildMetricsCsv(summary) {
  const header = [
    "region",
    "pixel_count",
    "valid_fraction",
    "g_median",
    "g_iqr",
    "s_median",
    "s_iqr",
    "tau_phi_ns_median",
    "tau_phi_ns_iqr",
    "tau_mod_ns_median",
    "tau_mod_ns_iqr",
    "tau_norm_ns_median",
    "tau_norm_ns_iqr",
    "delta_tau_ns_median",
    "fret_efficiency_median",
    "fret_efficiency_iqr",
    "cursor_g",
    "cursor_s",
    "cursor_radius",
  ];
  const rows = [header.join(",")];
  const w = summary.whole;
  rows.push(
    [
      "whole_valid",
      summary.qc.validPixels,
      fmtCsvNum(summary.qc.totalPixels > 0 ? summary.qc.validPixels / summary.qc.totalPixels : 0),
      fmtCsvNum(w.g.median),
      fmtCsvNum(w.g.iqr),
      fmtCsvNum(w.s.median),
      fmtCsvNum(w.s.iqr),
      fmtCsvNum(w.tauPhiNs.median),
      fmtCsvNum(w.tauPhiNs.iqr),
      fmtCsvNum(w.tauModNs.median),
      fmtCsvNum(w.tauModNs.iqr),
      fmtCsvNum(w.tauNormNs.median),
      fmtCsvNum(w.tauNormNs.iqr),
      fmtCsvNum(w.deltaTauNs.median),
      fmtCsvNum(w.fretEfficiency?.median),
      fmtCsvNum(w.fretEfficiency?.iqr),
      "",
      "",
      "",
    ].join(","),
  );
  for (const c of summary.cursors) {
    rows.push(
      [
        csvEscape(c.label),
        c.pixelCount,
        fmtCsvNum(c.validFraction),
        fmtCsvNum(c.g.median),
        fmtCsvNum(c.g.iqr),
        fmtCsvNum(c.s.median),
        fmtCsvNum(c.s.iqr),
        fmtCsvNum(c.tauPhiNs.median),
        fmtCsvNum(c.tauPhiNs.iqr),
        fmtCsvNum(c.tauModNs.median),
        fmtCsvNum(c.tauModNs.iqr),
        fmtCsvNum(c.tauNormNs.median),
        fmtCsvNum(c.tauNormNs.iqr),
        fmtCsvNum(c.deltaTauNs.median),
        fmtCsvNum(c.fretEfficiency?.median),
        fmtCsvNum(c.fretEfficiency?.iqr),
        fmtCsvNum(c.centerG),
        fmtCsvNum(c.centerS),
        fmtCsvNum(c.radius),
      ].join(","),
    );
  }
  return rows.join("\n") + "\n";
}

export function buildDefaultCursors(options) {
  return [
    {
      id: "cursor_1",
      label: options.cursor1Label ?? "Cursor 1",
      g: options.cursor1G ?? 0.68,
      s: options.cursor1S ?? 0.31,
      radius: options.cursor1R ?? 0.06,
    },
    {
      id: "cursor_2",
      label: options.cursor2Label ?? "Cursor 2",
      g: options.cursor2G ?? 0.78,
      s: options.cursor2S ?? 0.23,
      radius: options.cursor2R ?? 0.06,
    },
  ];
}

export function analyzeFlimPhasor(input, options = {}) {
  const frequencyMhz = Number(options.frequencyMhz ?? 80);
  const harmonic = Number(options.harmonic ?? 1);
  if (!Number.isFinite(frequencyMhz) || frequencyMhz <= 0) {
    throw new Error(`Laser repetition frequency must be positive (got ${frequencyMhz} MHz).`);
  }
  if (harmonic !== 1 && harmonic !== 2) {
    throw new Error(`Harmonic must be 1 or 2 (got ${harmonic}).`);
  }

  const intensityMin = Number(options.intensityMin ?? 0);
  const intensityMax =
    options.intensityMax != null && options.intensityMax !== "" && Number.isFinite(Number(options.intensityMax))
      ? Number(options.intensityMax)
      : Infinity;
  if (!Number.isFinite(intensityMin) || intensityMin < 0) {
    throw new Error(`Minimum intensity threshold must be >= 0 (got ${intensityMin}).`);
  }
  if (intensityMax < intensityMin) {
    throw new Error(`Maximum intensity (${intensityMax}) must be >= minimum intensity (${intensityMin}).`);
  }

  const medianSize = Number(options.medianSize ?? 3);
  const medianRepeat = Number(options.medianRepeat ?? 2);
  const warnings = [];

  let width;
  let height;
  let bins = null;
  let intensity;
  let rawG;
  let rawS;
  let calG;
  let calS;
  let calibrated = false;
  let calibration = null;
  let intensityDefinition;

  if (input.kind === "tcspc") {
    bins = input.bins;
    height = input.height;
    width = input.width;
    intensityDefinition = "photon_sum";

    if (options.binWidthNs != null && options.binWidthNs !== "" && Number.isFinite(Number(options.binWidthNs))) {
      const bw = Number(options.binWidthNs);
      if (bw <= 0) throw new Error(`Temporal bin width must be positive (got ${bw} ns).`);
      const periodFromBins = bins * bw;
      const periodFromFreq = 1000 / frequencyMhz;
      const relDiff = Math.abs(periodFromBins - periodFromFreq) / periodFromFreq;
      if (relDiff > 0.02) {
        warnings.push(
          `TCSPC window (${bins} × ${bw} ns = ${periodFromBins.toFixed(3)} ns) differs from 1/f (${periodFromFreq.toFixed(3)} ns at ${frequencyMhz} MHz) by ${(relDiff * 100).toFixed(1)}%. Harmonic DFT assumes bins span one full laser period.`,
        );
      }
    }

    const tcspc = phasorFromTcspcStack(input.data, bins, height, width, { harmonics: [harmonic] });
    intensity = tcspc.intensity;
    rawG = tcspc.harmonics[harmonic].g;
    rawS = tcspc.harmonics[harmonic].s;

    if (input.referenceDecay) {
      if (input.referenceDecay.length !== bins) {
        throw new Error(
          `IRF reference bin count (${input.referenceDecay.length}) does not match sample bin count (${bins}).`,
        );
      }
      const referenceLifetimeNs = Number(options.referenceLifetimeNs ?? 4.0);
      calibration = computeCalibrationFactor(input.referenceDecay, {
        frequencyMhz,
        referenceLifetimeNs,
        harmonic,
      });
      const cal = applyCalibration(rawG, rawS, calibration);
      calG = cal.g;
      calS = cal.s;
      calibrated = true;
    } else {
      calG = rawG;
      calS = rawS;
      calibrated = false;
      warnings.push(
        "No IRF reference decay supplied; phasor coordinates and lifetimes are uncalibrated (convolved with the instrument response function).",
      );
    }
  } else if (input.kind === "simfcs") {
    height = input.height;
    width = input.width;
    intensity = input.intensity;
    intensityDefinition = "simfcs_intensity";

    const hasH = harmonic === 1 ? input.hasHarmonic1 : input.hasHarmonic2;
    if (!hasH) {
      throw new Error(
        `Harmonic ${harmonic} modulation plane is empty (all zeros) in this SimFCS file. Select harmonic ${harmonic === 2 ? 1 : 2} instead.`,
      );
    }
    if (input.nonStandardDimension) {
      warnings.push(
        `SimFCS file dimensions are ${width}×${height} (non-standard extension beyond the classic 256×256 SimFCS .ref layout).`,
      );
    }
    if (input.referenceDecay || input.hasAttachedReference) {
      warnings.push(
        "SimFCS .ref/.r64 files are already IRF-referenced; attached reference file was ignored to prevent double calibration.",
      );
    }
    rawG = input.harmonics[harmonic].g;
    rawS = input.harmonics[harmonic].s;
    calG = rawG;
    calS = rawS;
    calibrated = true;
  } else {
    throw new Error(`Unsupported FLIM input kind "${input?.kind}". Expected "tcspc" or "simfcs".`);
  }

  // Step 3: Exact NaN-aware nearest-edge median filter BEFORE intensity thresholding
  const smoothed = medianFilterPhasor(calG, calS, height, width, {
    size: medianSize,
    repeat: medianRepeat,
  });

  // Step 4: Intensity threshold, apparent/normal lifetimes, and physical QC
  const lifetimes = computeLifetimeMaps(smoothed.g, smoothed.s, intensity, {
    frequencyMhz,
    harmonic,
    intensityMin,
    intensityMax,
  });

  if (lifetimes.validCount === 0) {
    throw new Error(
      `No pixels remain after intensity thresholding (intensityMin=${intensityMin}). Lower the threshold and retry.`,
    );
  }

  // Step 5: Optional FRET trajectory & efficiency mapping
  let fretTrajectory = null;
  let fretMap = null;
  let fretMappedCount = 0;
  if (options.enableFret) {
    fretTrajectory = computeFretTrajectory({
      frequencyMhz,
      harmonic,
      donorLifetimeNs: options.donorLifetimeNs,
      donorG: Number(options.donorG ?? 0.72),
      donorS: Number(options.donorS ?? 0.45),
      donorFretting: Number(options.donorFretting ?? 1.0),
      donorBackground: Number(options.donorBackground ?? 0.0),
      backgroundG: Number(options.backgroundG ?? 0.0),
      backgroundS: Number(options.backgroundS ?? 0.0),
      steps: Number(options.fretSteps ?? 1001),
    });
    warnings.push(...fretTrajectory.warnings);
    const fretRes = mapFretEfficiency(smoothed.g, smoothed.s, lifetimes.validMask, fretTrajectory, {
      maxDist: Number(options.fretMaxDist ?? 0.05),
    });
    fretMap = fretRes.efficiencyMap;
    fretMappedCount = fretRes.mappedCount;
  }

  // Step 6: Circular phasor-ROI cursor back-projection
  const cursorSpecs = options.cursors ?? buildDefaultCursors(options);
  const cursorResult = evaluateCursors(
    smoothed.g,
    smoothed.s,
    lifetimes.validMask,
    lifetimes,
    fretMap,
    cursorSpecs,
  );

  const whole = {
    g: summarizeValues(smoothed.g, lifetimes.validMask),
    s: summarizeValues(smoothed.s, lifetimes.validMask),
    tauPhiNs: summarizeValues(lifetimes.tauPhi, lifetimes.validMask),
    tauModNs: summarizeValues(lifetimes.tauMod, lifetimes.validMask),
    tauNormNs: summarizeValues(lifetimes.tauNorm, lifetimes.validMask),
    deltaTauNs: summarizeValues(lifetimes.deltaTau, lifetimes.validMask),
    fretEfficiency: fretMap ? summarizeValues(fretMap, lifetimes.validMask) : null,
  };

  const summary = {
    sourceKind: input.kind,
    width,
    height,
    bins,
    frequencyMhz,
    harmonic,
    intensityDefinition,
    intensityMin,
    intensityMax: Number.isFinite(intensityMax) ? intensityMax : null,
    medianSize,
    medianRepeat,
    calibrated,
    calibration,
    qc: lifetimes.qc,
    whole,
    fret: fretTrajectory
      ? {
          enabled: true,
          donorLifetimeNs: fretTrajectory.donorLifetimeNs,
          donorG: fretTrajectory.donorG,
          donorS: fretTrajectory.donorS,
          inputDonorG: fretTrajectory.inputDonorG,
          inputDonorS: fretTrajectory.inputDonorS,
          donorFretting: fretTrajectory.donorFretting,
          donorBackground: fretTrajectory.donorBackground,
          backgroundG: fretTrajectory.backgroundG,
          backgroundS: fretTrajectory.backgroundS,
          maxDist: Number(options.fretMaxDist ?? 0.05),
          mappedPixels: fretMappedCount,
          mappedFraction: lifetimes.validCount > 0 ? fretMappedCount / lifetimes.validCount : 0,
        }
      : { enabled: false },
    cursors: cursorResult.summaries,
    cursorOverlapCount: cursorResult.overlapCount,
    warnings,
  };

  const metricsCsv = buildMetricsCsv(summary);

  return {
    width,
    height,
    intensity,
    rawG,
    rawS,
    calG,
    calS,
    g: smoothed.g,
    s: smoothed.s,
    validMask: lifetimes.validMask,
    tauPhi: lifetimes.tauPhi,
    tauMod: lifetimes.tauMod,
    tauNorm: lifetimes.tauNorm,
    deltaTau: lifetimes.deltaTau,
    fretTrajectory,
    fretEfficiency: fretMap,
    cursorMask: cursorResult.mask,
    summary,
    metricsCsv,
  };
}

export function recomputeCursors(analysis, cursors) {
  const lifetimes = {
    tauPhi: analysis.tauPhi,
    tauMod: analysis.tauMod,
    tauNorm: analysis.tauNorm,
    deltaTau: analysis.deltaTau,
  };
  const cursorResult = evaluateCursors(
    analysis.g,
    analysis.s,
    analysis.validMask,
    lifetimes,
    analysis.fretEfficiency,
    cursors,
  );
  const summary = {
    ...analysis.summary,
    cursors: cursorResult.summaries,
    cursorOverlapCount: cursorResult.overlapCount,
  };
  return {
    ...analysis,
    cursorMask: cursorResult.mask,
    summary,
    metricsCsv: buildMetricsCsv(summary),
  };
}
