// Immediate raw (unfitted) spectrum preview helpers for single-voxel and group
// MR spectroscopy inputs. Pure, Node-tested, styled exclusively with the shared
// theme classes via @neurodesk/lcmodel/spectrum-export (zero hardcoded colors).
import { rawValues } from "@neurodesk/lcmodel/inputs";
import { fidToSpectrum } from "@neurodesk/lcmodel/mrsi-ingest";
import { isEdited } from "@neurodesk/lcmodel/pipeline";
import { renderSpectrumSvg } from "@neurodesk/lcmodel/spectrum-export";

const PPM_REFERENCE = 4.65;
export const RAW_PREVIEW_RANGE = Object.freeze([4.5, 0.2]);
export const MEGA_PREVIEW_RANGE = Object.freeze([4.5, 0.5]);

function finiteMinMax(values) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : [0, 0];
}

function hasUsableTrace(trace) {
  return Boolean(
    trace
    && trace.ppm?.length >= 2
    && trace.real?.length === trace.ppm.length
    && trace.ppm.some(Number.isFinite)
    && trace.real.some(Number.isFinite),
  );
}

/**
 * Lightweight FID-A options for an immediate raw preview: skips bad-average
 * rejection and iterative drift alignment while still combining coils,
 * averaging transients, and optionally applying single-shot zero-order phasing
 * and chemical-shift referencing.
 */
export function previewProcessOptions(input, index, { phaseAndReference = true } = {}) {
  const ds = input?.kind === "fida" ? input.datasets?.[index] : null;
  const edited = ds?.header?.editing ? isEdited(input, index) : undefined;
  return {
    removeBadAverages: false,
    driftCorrection: false,
    phaseAndReference,
    ...(edited !== undefined ? { edited } : {}),
  };
}

/**
 * Build a raw preview descriptor from an `mrs_process` worker response.
 * Uses neutral `data`/`reference` trace kinds (never `fit`) so the preview is
 * visually and semantically distinct from a completed LCModel/QUEST fit.
 */
export function buildFidaRawPreview(processed, { label = "", edited = false } = {}) {
  if (!hasUsableTrace(processed?.spectrum)) return null;
  const spec = processed.spectrum;
  const isMega = Boolean(edited || hasUsableTrace(processed?.editOff));

  if (isMega && hasUsableTrace(processed?.editOff)) {
    const off = processed.editOff;
    const [, diffMax] = finiteMinMax(spec.real);
    const [offMin, offMax] = finiteMinMax(off.real);
    const pad = Math.max(1e-9, (offMax - offMin) * 0.12);
    const lift = diffMax - offMin + pad;
    return {
      kind: "fida",
      edited: true,
      label,
      ppm: spec.ppm,
      series: [
        { values: spec.real, kind: "data", label: "Raw difference (unfitted)" },
        { values: off.real, ppm: off.ppm, kind: "reference", label: "Raw edit-OFF (unfitted)", offset: lift },
      ],
      range: [...MEGA_PREVIEW_RANGE],
      ariaLabel: label
        ? `Raw unfitted MEGA-PRESS spectrum preview for ${label}`
        : "Raw unfitted MEGA-PRESS spectrum preview",
    };
  }

  return {
    kind: "fida",
    edited: Boolean(edited),
    label,
    ppm: spec.ppm,
    series: [{ values: spec.real, kind: "data", label: "Raw spectrum (unfitted)" }],
    range: [...(edited ? MEGA_PREVIEW_RANGE : RAW_PREVIEW_RANGE)],
    ariaLabel: label
      ? `Raw unfitted spectrum preview for ${label}`
      : "Raw unfitted spectrum preview",
  };
}

/**
 * Compute an immediate raw spectrum preview directly from an LCModel `.RAW`
 * file's FID using FID-A's conjugate convention `(re, -im)` and zero-order
 * peak phasing over the metabolite singlet band (1.8–3.4 ppm).
 */
export function buildRawFilePreview(rawText, { hzpppm, deltat, edited = false, label = "" } = {}) {
  if (!rawText || !(Number.isFinite(hzpppm) && hzpppm > 0) || !(Number.isFinite(deltat) && deltat > 0)) {
    return null;
  }
  let values;
  try {
    values = rawValues(rawText);
  } catch {
    return null;
  }
  const n = values.length >> 1;
  if (n < 8) return null;
  const fidRe = new Float64Array(n);
  const fidIm = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    fidRe[i] = values[2 * i];
    fidIm[i] = -values[2 * i + 1];
  }
  const spec = fidToSpectrum(fidRe, fidIm, {
    spectralWidthHz: 1 / deltat,
    frequencyMhz: hzpppm,
    refPpm: PPM_REFERENCE,
  });

  // Zero-order phase the strongest peak in the metabolite band (1.8–3.4 ppm,
  // falling back to 0.5–4.2 ppm) so real-part peaks display upright without
  // distorting line shapes into broad magnitude tails.
  let peakIdx = -1;
  let peakMag = 0;
  for (const [lo, hi] of [[1.8, 3.4], [0.5, 4.2]]) {
    for (let i = 0; i < n; i += 1) {
      const p = spec.ppm[i];
      if (p < lo || p > hi) continue;
      const m = Math.hypot(spec.real[i], spec.imag[i]);
      if (m > peakMag) {
        peakMag = m;
        peakIdx = i;
      }
    }
    if (peakIdx >= 0) break;
  }

  const phased = new Float32Array(n);
  if (peakIdx >= 0 && peakMag > 0) {
    const phi = -Math.atan2(spec.imag[peakIdx], spec.real[peakIdx]);
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    for (let i = 0; i < n; i += 1) {
      phased[i] = spec.real[i] * cos - spec.imag[i] * sin;
    }
  } else {
    phased.set(spec.real);
  }

  return {
    kind: "raw",
    edited: Boolean(edited),
    label,
    ppm: Array.from(spec.ppm),
    series: [{ values: phased, kind: "data", label: "Raw spectrum (unfitted)" }],
    range: [...(edited ? MEGA_PREVIEW_RANGE : RAW_PREVIEW_RANGE)],
    ariaLabel: label
      ? `Raw unfitted spectrum preview for ${label}`
      : "Raw unfitted spectrum preview",
  };
}

/** Detect a WebAssembly trap / runtime error that may leave worker state corrupted. */
export function isWasmTrap(error) {
  return Boolean(
    error?.trap
    || error?.name === "RuntimeError"
    || (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError),
  );
}

/**
 * Fetch a raw spectrum preview from a loaded worker session for FID-A dataset
 * `index`. Retries once without auto-phasing if phasing/referencing fails on an
 * atypical or signal-free file, propagates AbortError and WebAssembly traps so
 * callers can cancel or recycle compromised workers, and returns null on normal
 * processing errors rather than failing the import.
 */
export async function fetchFidaRawPreview(session, inputObj, index, signal) {
  if (!session || inputObj?.kind !== "fida") return null;
  const ds = inputObj.datasets?.[index];
  if (!ds) return null;
  const label = ds.label ?? ds.name ?? "";
  const edited = isEdited(inputObj, index);

  const runOnce = async (phaseAndReference) => {
    signal?.throwIfAborted();
    const result = await session.run(
      {
        type: "process",
        dataset: index,
        options: previewProcessOptions(inputObj, index, { phaseAndReference }),
      },
      [],
      { onProgress: () => {} },
    );
    signal?.throwIfAborted();
    return buildFidaRawPreview(result, { label, edited });
  };

  try {
    const preview = await runOnce(true);
    if (preview) return preview;
  } catch (error) {
    if (error?.name === "AbortError" || signal?.aborted) throw error;
    if (isWasmTrap(error)) throw error;
  }
  try {
    return await runOnce(false);
  } catch (error) {
    if (error?.name === "AbortError" || signal?.aborted) throw error;
    if (isWasmTrap(error)) throw error;
    return null;
  }
}

/**
 * Fetch a raw spectrum preview while recycling any worker session that hits a
 * WebAssembly trap so subsequent fitting always starts from a fresh worker.
 */
export async function fetchFidaRawPreviewOrRecycle(session, inputObj, index, { signal, onTrap } = {}) {
  try {
    return await fetchFidaRawPreview(session, inputObj, index, signal);
  } catch (error) {
    if (error?.name === "AbortError" || signal?.aborted) throw error;
    if (isWasmTrap(error)) {
      onTrap?.(error, session);
      return null;
    }
    throw error;
  }
}

/** Render a raw preview descriptor to theme-aware SVG markup. */
export function renderRawPreviewSvg(preview, { range = null, height = 420 } = {}) {
  if (!preview?.ppm?.length || !preview?.series?.length) return "";
  const plotRange = range ?? preview.range ?? RAW_PREVIEW_RANGE;
  const title = preview.label
    ? `Raw spectrum preview (unfitted) — ${preview.label}`
    : "Raw spectrum preview (unfitted)";
  return renderSpectrumSvg({
    ppm: preview.ppm,
    series: preview.series,
    range: plotRange,
    height,
    title,
    showRefs: true,
    showLegend: true,
    standalone: false,
    ariaLabel: preview.ariaLabel || title,
  }).svg;
}

/** Viewer caption explaining the unfitted preview and next step. */
export function rawPreviewCaption(preview, { datasetCount = 1 } = {}) {
  const target = preview?.label ? ` — ${preview.label}` : "";
  const action = datasetCount > 1
    ? `Check the basis set, then fit all ${datasetCount} datasets.`
    : "Check the basis set, then preprocess and fit.";
  const series = Array.isArray(preview?.series) ? preview.series : [];
  const hasDifferenceTrace = series.some((trace) =>
    trace?.kind === "data" && (/difference/i.test(trace?.label ?? "") || (preview?.edited && !trace?.label)),
  );
  const hasEditOffTrace = series.some((trace) =>
    trace?.kind === "reference" && (/edit-?off/i.test(trace?.label ?? "") || (preview?.edited && !trace?.label)),
  );
  if (hasEditOffTrace && hasDifferenceTrace) {
    return `Raw MEGA-PRESS preview (unfitted: edit-OFF top, difference bottom)${target}. ${action}`;
  }
  return `Raw spectrum preview (unfitted)${target}. ${action}`;
}
