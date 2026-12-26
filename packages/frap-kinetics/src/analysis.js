// Unified FRAP Kinetics pipeline (curve, CSV/TSV table, and 2D+T movie) + CSV output formatters.

import { fitFrapModels } from "./models.js";
import { normalizeFrapTrace } from "./normalize.js";
import { detectBleachFrame, extractMovieTraces } from "./roi.js";
import { parseFrapTable } from "./table.js";

/**
 * Analyze a pre-extracted FRAP intensity-time curve.
 */
export function analyzeFrapCurve(input, options = {}) {
  const { timeSec, bleach, reference = null, background = null } = input;
  const bleachDelaySec = Number(options.bleachDelaySec ?? 0);
  if (!Number.isFinite(bleachDelaySec) || bleachDelaySec < 0) {
    throw new Error(`bleachDelaySec must be a finite number ≥ 0 (got ${options.bleachDelaySec}).`);
  }

  const warnings = [...(input.warnings ?? [])];
  const bleachStep =
    input.bleachStep ??
    detectBleachFrame(bleach, {
      bleachFrame: options.bleachFrame ?? "auto",
      minPostFrames: 6,
    });
  if (!input.bleachStep) warnings.push(...bleachStep.warnings);
  const bleachFrame = bleachStep.bleachFrame;

  const norm = normalizeFrapTrace({
    timeSec,
    bleach,
    reference,
    background,
    bleachFrame,
    normalization: options.normalization ?? "double",
  });
  warnings.push(...norm.warnings);

  const n = timeSec.length;
  const nPost = n - bleachFrame;
  const t0 = timeSec[bleachFrame];
  const timePostSec = new Float64Array(nPost);
  const yPost = new Float64Array(nPost);
  for (let i = 0; i < nPost; i++) {
    timePostSec[i] = timeSec[bleachFrame + i] - t0 + bleachDelaySec;
    yPost[i] = norm.normalized[bleachFrame + i];
  }

  let bleachRadiusUm = null;
  if (options.bleachRadiusUm != null && options.bleachRadiusUm !== "") {
    const w = Number(options.bleachRadiusUm);
    if (!Number.isFinite(w) || w <= 0) {
      throw new Error(`bleachRadiusUm must be a positive number (got ${options.bleachRadiusUm}).`);
    }
    bleachRadiusUm = w;
  } else if (Number.isFinite(input.bleachRadiusUm) && input.bleachRadiusUm > 0) {
    bleachRadiusUm = input.bleachRadiusUm;
  }

  // For CSV/curve inputs, physical D is permitted only when user explicitly supplies circular bleachRadiusUm
  // (or caller explicitly confirms circular geometry from a verified unclipped circle ROI).
  const geometryValidForSoumpasis =
    input.geometryValidForSoumpasis != null
      ? Boolean(input.geometryValidForSoumpasis) && bleachRadiusUm != null
      : bleachRadiusUm != null && options.geometryConfirmed !== false;

  const fit = fitFrapModels({
    timePostSec,
    yPost,
    bleachRadiusUm,
    geometryValidForSoumpasis,
    model: options.model ?? "auto",
  });
  warnings.push(...fit.warnings);

  if (norm.effectiveMode === "single") {
    warnings.push(
      "Single normalization has no acquisition-photobleaching reference; reported mobile fraction is an apparent recovery fraction.",
    );
  }

  // Assemble full-trace arrays aligned to all frames (null for pre-bleach fits)
  const postTimeFull = new Array(n).fill(null);
  const fit1Full = new Array(n).fill(null);
  const fit2Full = new Array(n).fill(null);
  const fitSFull = new Array(n).fill(null);
  const residFull = new Array(n).fill(null);
  const selModel = fit.selectedModel !== "none" ? fit.models[fit.selectedModel] : null;

  for (let i = 0; i < nPost; i++) {
    const idx = bleachFrame + i;
    postTimeFull[idx] = timePostSec[i];
    fit1Full[idx] = fit.models.single_exp.fitted?.[i] ?? null;
    fit2Full[idx] = fit.models.double_exp.fitted?.[i] ?? null;
    fitSFull[idx] = fit.models.soumpasis.fitted?.[i] ?? null;
    residFull[idx] = selModel?.residuals?.[i] ?? null;
  }

  const dedupWarnings = [...new Set(warnings)];

  return {
    sourceKind: input.sourceKind ?? "curve",
    bleachFrame,
    bleachTimeSec: t0,
    bleachDelaySec,
    bleachRadiusUm,
    geometryValidForSoumpasis,
    bleachStep: {
      bleachFrame: bleachStep.bleachFrame,
      autoDetected: bleachStep.autoDetected,
      stepSnr: bleachStep.stepSnr,
      stepDrop: bleachStep.stepDrop,
    },
    normalization: {
      requestedMode: norm.requestedMode,
      effectiveMode: norm.effectiveMode,
      usedReference: norm.usedReference,
      usedBackground: norm.usedBackground,
      bleachPreMean: norm.bleachPreMean,
      referencePreMean: norm.referencePreMean,
    },
    qc: norm.qc,
    constantModel: fit.constantModel,
    models: fit.models,
    requestedModel: fit.requestedModel,
    selectedModel: fit.selectedModel,
    bounds: fit.bounds,
    curves: {
      timeSec: Array.from(timeSec),
      postBleachSec: postTimeFull,
      rawBleach: Array.from(bleach),
      rawReference: reference ? Array.from(reference) : null,
      rawBackground: background ? Array.from(background) : null,
      baseNormalized: Array.from(norm.baseNormalized),
      normalized: Array.from(norm.normalized),
      fitSingleExp: fit1Full,
      fitDoubleExp: fit2Full,
      fitSoumpasis: fitSFull,
      residualSelected: residFull,
    },
    tableMeta: input.tableMeta ?? null,
    roiSummary: input.roiSummary ?? null,
    bitmask: input.bitmask ?? null,
    width: input.width ?? null,
    height: input.height ?? null,
    warnings: dedupWarnings,
  };
}

/**
 * Parse and analyze a FRAP CSV/TSV table.
 */
export function analyzeFrapTable(rawTable, options = {}) {
  const parsed = parseFrapTable(rawTable, {
    timeColumn: options.timeColumn,
    bleachColumn: options.bleachColumn,
    referenceColumn: options.referenceColumn,
    backgroundColumn: options.backgroundColumn,
  });
  return analyzeFrapCurve(
    {
      sourceKind: "table",
      timeSec: parsed.timeSec,
      bleach: parsed.bleach,
      reference: parsed.reference,
      background: parsed.background,
      warnings: parsed.warnings,
      tableMeta: {
        rowCount: parsed.rowCount,
        headers: parsed.headers,
        numericColumns: parsed.numericColumns,
        timeUnit: parsed.timeUnit,
        timeUnitExplicit: parsed.timeUnitExplicit,
        columns: parsed.columns,
      },
    },
    options,
  );
}

/**
 * Extract ROIs from a 2D+T fluorescence stack and run full FRAP kinetic analysis.
 */
export function analyzeFrapMovie(stack, options = {}) {
  const extracted = extractMovieTraces(stack, options);
  return analyzeFrapCurve(
    {
      sourceKind: "movie",
      timeSec: extracted.timeSec,
      bleach: extracted.bleach,
      reference: extracted.reference,
      background: extracted.background,
      bleachStep: extracted.bleachStep,
      bleachRadiusUm: extracted.roiSummary.bleachRadiusUm,
      geometryValidForSoumpasis: extracted.roiSummary.geometryValidForSoumpasis,
      roiSummary: extracted.roiSummary,
      bitmask: extracted.bitmask,
      width: extracted.width,
      height: extracted.height,
      warnings: extracted.warnings,
    },
    options,
  );
}

function fmtCsv(v, digits = 6) {
  if (v == null || (typeof v === "number" && !Number.isFinite(v))) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (v === 0) return "0";
    if (Math.abs(v) < 1e-3 || Math.abs(v) >= 1e7) return Number(v.toPrecision(digits)).toString();
    return Number(v.toFixed(digits)).toString();
  }
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

/**
 * Format model comparison metrics table (`frap-kinetics_metrics.csv`).
 */
export function formatMetricsCsv(result) {
  const header = [
    "model",
    "selected",
    "identifiable",
    "normalization",
    "y0",
    "y_inf",
    "A_or_A1",
    "k_or_k1_per_s",
    "A2",
    "k2_per_s",
    "tau_d_s",
    "t_half_s",
    "t_half_se_s",
    "t_half_fast_s",
    "t_half_slow_s",
    "mobile_fraction",
    "mobile_fraction_se",
    "immobile_fraction",
    "apparent_D_um2_per_s",
    "apparent_D_se_um2_per_s",
    "r2",
    "rmse",
    "aicc",
    "delta_aicc",
    "delta_aicc_vs_null",
    "lag1_autocorr",
    "notes",
  ];
  const rows = [header.join(",")];
  for (const id of ["single_exp", "double_exp", "soumpasis"]) {
    const m = result.models[id];
    const p = m.params ?? {};
    rows.push(
      [
        id,
        result.selectedModel === id,
        m.identifiable,
        result.normalization.effectiveMode,
        p.y0,
        m.yInf,
        id === "double_exp" ? p.A1 : p.A,
        id === "single_exp" ? p.k : id === "double_exp" ? p.k1 : null,
        id === "double_exp" ? p.A2 : null,
        id === "double_exp" ? p.k2 : null,
        id === "soumpasis" ? p.tauD : null,
        m.halfTimeSec,
        m.halfTimeSeSec,
        m.fastHalfTimeSec ?? null,
        m.slowHalfTimeSec ?? null,
        m.mobileFraction,
        m.mobileFractionSe,
        m.immobileFraction,
        m.diffusionUm2PerSec,
        m.diffusionSeUm2PerSec,
        m.r2,
        m.rmse,
        m.aicc,
        m.deltaAicc,
        m.deltaAiccVsNull,
        m.lag1Autocorr,
        m.identifiabilityNotes.join("; "),
      ]
        .map((v) => fmtCsv(v, 6))
        .join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

/**
 * Format per-frame raw, normalized, fitted, and residual FRAP curves (`frap-kinetics_curves.csv`).
 */
export function formatCurvesCsv(result) {
  const header = [
    "frame",
    "time_s",
    "post_bleach_s",
    "raw_bleach",
    "raw_reference",
    "raw_background",
    "base_normalized",
    "normalized",
    "fit_single_exp",
    "fit_double_exp",
    "fit_soumpasis",
    "residual_selected",
  ];
  const c = result.curves;
  const rows = [header.join(",")];
  for (let i = 0; i < c.timeSec.length; i++) {
    rows.push(
      [
        i,
        c.timeSec[i],
        c.postBleachSec[i],
        c.rawBleach[i],
        c.rawReference ? c.rawReference[i] : null,
        c.rawBackground ? c.rawBackground[i] : null,
        c.baseNormalized[i],
        c.normalized[i],
        c.fitSingleExp[i],
        c.fitDoubleExp[i],
        c.fitSoumpasis[i],
        c.residualSelected[i],
      ]
        .map((v) => fmtCsv(v, 6))
        .join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}
