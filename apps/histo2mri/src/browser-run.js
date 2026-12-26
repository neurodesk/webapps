// The in-browser registration (@neurodesk/histo2mri, histo2mri v0.2.0 in WebAssembly):
// when a case can run here, the labels the transform grid records, the request the engine takes
// and the run log written next to the grid. DOM-free (test/browser-run.test.js).
//
// The engine registers a cleaned slide with its tissue mask (both TIFF), or a raw slide (TIFF or
// PNG) that it first cleans with cleanslide v0.2.0 at a working resolution of at most 20 µm
// (--cleanslide), at any rotation. Cleaned PNG/JPEG sections still run through the exported
// command. Pixel size and mounting come from the validated form only (spec.js); nothing is
// defaulted.
import { parseBackgroundThreshold, parsePixelSize, parseRansacSampleSize, parseRotation, validate } from "./spec.js";
import { isMirrored } from "./section-geometry.js";

/** histo2mri release the engine reproduces (the container the parity fixtures came from). */
export const REFERENCE_VERSION = "0.2.0";
/** cleanslide release the engine reproduces for raw-slide cleaning. */
export const CLEANSLIDE_VERSION = "0.2.0";
const TIFF = /\.tiff?$/i;
const RAW_SLIDE = /\.(tiff?|png)$/i;

/** The coarsest pixel cleanslide runs at in the browser; finer slides are box-averaged to it. */
export const CLEANSLIDE_MAX_WORKING_UM = 20;

/**
 * The pixel size cleanslide works at for a raw slide of `pixelUm`: floor(20 / pixel) raw pixels
 * averaged per side, or the slide's own from 20 µm up (as the engine's working_factor).
 */
export function cleanslideWorkingUm(pixelUm, capUm = CLEANSLIDE_MAX_WORKING_UM) {
  if (!(pixelUm > 0)) return null;
  if (pixelUm >= capUm) return pixelUm;
  return Math.max(1, Math.floor((capUm / pixelUm) * (1 + 1e-12))) * pixelUm;
}

/** Shortlist workers for Step 1B: one per spare core, at most 8 (results do not depend on it). */
export function browserWorkerCount(hardwareConcurrency) {
  const cores = Number.isInteger(hardwareConcurrency) && hardwareConcurrency > 0 ? hardwareConcurrency : 2;
  return Math.max(1, Math.min(8, cores - 1));
}

/** Why Run in browser waits when the raw MRI is to be prepared and this browser has not been checked yet. */
export const PREPROCESS_FIRST = "Checking whether this browser can preprocess the raw MRI…";
/** Said when that check itself fails; the error goes to the hint's tooltip and the log. */
export const PREPROCESS_CHECK_FAILED = "The in-browser preprocessing check failed. Use Run on compute server or Export CLI.";

const formatSpacing = (values) => values.map((value) => Number(Number(value).toPrecision(3))).join("×");

/** Measurements of a prepared MRI, from its sidecar: geometry and mask volume only. */
export function preparedSummary({ sidecar, mri, simulated }) {
  const m = sidecar?.Measurements ?? {};
  const size = m.final_size ?? mri.dims;
  const spacing = m.final_spacing_mm ?? mri.header.voxelSize.map(Math.abs);
  const mask = Number.isFinite(m.brain_mask_cm3) ? ` · mask ${m.brain_mask_cm3.toFixed(1)} cm³` : "";
  return `${simulated ? "Simulated" : "Prepared"} MRI: ${size.join("×")} voxels at ${formatSpacing(spacing)} mm${mask}`;
}

/** What a visible hint may hold (docs/architecture/interface-standard.md). */
const HINT_MAX_CHARS = 90;

/** Those measurements as a hint. Too long to show, as only an unusual header makes them, they are its detail. */
export function preparedHint(entry) {
  const text = preparedSummary(entry);
  if (text.length <= HINT_MAX_CHARS) return { text };
  return { text: `${entry.simulated ? "Simulated" : "Prepared"} MRI ready, with unusual measurements.`, detail: text };
}

/**
 * Whether the form's case can be registered in this browser. With `preprocessMri` it needs the
 * prepared MRI and brain mask (`preparedMri`), or a browser that can prepare them first
 * (`browserPreprocess`, @neurodesk/histo2mri/mri-preprocess assessBrowserMriPreprocess): then the
 * run prepares the MRI in the browser before it registers.
 * @param {object} form spec.js validate() input, plus `preparedMri` (boolean) and
 *   `browserPreprocess` ({ ok, reason, detail } or null while it is checked)
 * @returns {{ ready: boolean, reason: string | null, blocker: boolean, prepares: boolean, detail?: string | null }} `blocker`
 *   marks a reason that only the in-browser run has (the exported command still works), worth
 *   showing on its own; `prepares` that the run prepares the raw MRI first; `detail` explains why
 *   this browser cannot.
 */
export function browserRunReadiness(form) {
  const { errors } = validate(form);
  const first = Object.values(errors)[0];
  if (first) return { ready: false, blocker: false, reason: first, prepares: false };
  // The raw MRI is prepared first: already (here or on a compute server), or in this browser when
  // it has WebGPU and the memory for N4 and SynthSeg 2.0 at 1 mm. Never anything coarser.
  const prepares = Boolean(form.preprocessMri && !form.preparedMri);
  if (prepares && !form.browserPreprocess?.ok) {
    return { ready: false, blocker: true, reason: form.browserPreprocess?.reason || PREPROCESS_FIRST, detail: form.browserPreprocess?.detail ?? null, prepares: false };
  }
  if (form.cleanslide) {
    if (!RAW_SLIDE.test(form.histology.name)) {
      return { ready: false, blocker: true, reason: "Run in browser cleans TIFF or PNG raw slides; export the CLI for others.", prepares: false };
    }
    return { ready: true, blocker: false, reason: null, prepares };
  }
  if (!TIFF.test(form.histology.name) || !TIFF.test(form.tissueMask.name)) {
    return { ready: false, blocker: true, reason: "Run in browser reads TIFF slides and masks; export the CLI for PNG or JPEG.", prepares: false };
  }
  return { ready: true, blocker: false, reason: null, prepares };
}

const stem = (name) => name.replace(/\.ome\.tiff?$/i, "").replace(/\.[^.]+$/, "");

function intPair(value) {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) ? value.map((v) => Math.trunc(v)) : null;
}

/**
 * The labels the v5 grid records. A BIDS-named cleanslide derivative gets histo2mri bids' labels
 * (subject, sample, stain, section base); any other name histo2mri register's (section = file
 * stem). cleanslide's sidecar adds the crop of the raw slide (Measurements.crop_origin_xy,
 * source_shape_hw), as histo2mri bids reads it.
 */
export function exportMetaFor(histologyName, mriName, sidecarJson, section = null) {
  const measurements = sidecarJson?.Measurements ?? {};
  const crop = { cropOriginXy: intPair(measurements.crop_origin_xy), sourceShapeHw: intPair(measurements.source_shape_hw) };
  const base = stem(histologyName);
  const bids = /^(sub-[A-Za-z0-9]+)_(ses-[A-Za-z0-9]+_)?(sample-[A-Za-z0-9]+)(?:_stain-([A-Za-z0-9]+))?/.exec(base);
  const sources = { histoSource: histologyName, mriSource: mriName };
  if (section) return {
    ...sources, sectionId: section.id, subjectId: section.subject, sample: `sample-${section.sample}`,
    stain: section.stain, ...crop, labels: "histo2mri bids",
  };
  if (!bids) return { ...sources, sectionId: base, ...crop, labels: "histo2mri register" };
  const [, subject, session = "", sample, stain = ""] = bids;
  const sectionId = `${subject}_${session}${sample}${stain ? `_stain-${stain}` : ""}`;
  return { ...sources, subjectId: subject, sample, stain, sectionId, ...crop, labels: "histo2mri bids" };
}

/** Compute runs store "section" in the grid. Prefer the downloaded grid's name to a replacement slide. */
export function resolveSectionId({ gridSectionId, gridFileName, histologyFileName }) {
  const id = gridSectionId?.trim() || "";
  if (id && id !== "section") return id;
  const prefix = gridFileName?.match(/^(.+)_transform_grid\.npz$/i)?.[1].trim();
  if (prefix && prefix !== "section") return prefix;
  return histologyFileName ? exportMetaFor(histologyFileName, "", null).sectionId : id;
}

/**
 * The engine request's settings from the validated form (files are added by the caller). With
 * --cleanslide, `cleanslide` carries the background threshold (0-255 or "auto") as cleanslide
 * takes it.
 */
export function engineSettings(form) {
  const [x, y = x] = parsePixelSize(form.pixelSize.text).values;
  const settings = {
    pixelSizeUm: [x, y],
    mounting: { orientation: form.orientation, rotationDeg: parseRotation(form.rotation).value, flip: form.flip },
    ransacSampleSize: parseRansacSampleSize(form.ransacSampleSize).value,
    profile: form.profile,
  };
  if (form.cleanslide) {
    const threshold = parseBackgroundThreshold(form.threshold).value;
    settings.cleanslide = { backgroundThreshold: threshold === "auto" ? "auto" : Number(threshold), maxWorkingUm: CLEANSLIDE_MAX_WORKING_UM };
  }
  return settings;
}

/** Output file names: <section>_transform_grid.npz, as histo2mri names them, and the run log. */
export function outputNames(sectionId) {
  const safe = String(sectionId || "section").replace(/[^\w.-]+/g, "_");
  return { grid: `${safe}_transform_grid.npz`, log: `${safe}_browser_run_log.json` };
}

/** One line per stage for the technical log. */
export function stageLine(stage, seconds) {
  const name = stage === "export" ? "Export" : stage === "cleanslide" ? "cleanslide" : `Step ${stage}`;
  return `${name} done in ${seconds.toFixed(2)} s`;
}

/** The technical log's line for cleanslide's result (the engine's `info` of its done event). */
export function cleanslideLine(info) {
  const m = info.info;
  const threshold = `threshold ${m.background_threshold}${m.background_threshold_estimated ? " (auto)" : ""}`;
  const crop = info.raw_crop_origin_xy ? `crop ${info.clean_shape_hw[1]}×${info.clean_shape_hw[0]} at raw ${info.raw_crop_origin_xy.join(",")}` : "not cropped";
  return `cleanslide: ${info.raw_shape_hw[1]}×${info.raw_shape_hw[0]} at ${info.raw_pixel_size_um} µm → ${info.working_pixel_size_um} µm (box ${info.factor}), ${threshold}, tissue ${m.mask_area_mm2.toFixed(1)} mm², ${crop}`;
}

const STAGE_TEXT = {
  cleanslide: "Cleaning the slide",
  "1A": "Reading the section and MRI",
  "1B": "Matching patches",
  "1C": "Fitting the plane and initial surface",
  "1D": "Refining the curved sheet",
  export: "Writing the transform grid",
};
// Shares of a typical run (NextBrain sections, 4 workers): the bar moves by stage and in it.
const STAGE_WEIGHT = { "1A": 0.15, "1B": 0.4, "1C": 0.01, "1D": 0.43, export: 0.01 };
// With cleanslide first: reading and box-averaging the raw slide, then a quick 1A.
const STAGE_WEIGHT_RAW = { cleanslide: 0.25, "1A": 0.03, "1B": 0.32, "1C": 0.01, "1D": 0.38, export: 0.01 };
const STAGE_ORDER = ["cleanslide", "1A", "1B", "1C", "1D", "export"];

/**
 * Status text and overall fraction for an engine progress event.
 * @param {object} event
 * @param {{ workingUm?: number | null }} [run] with `workingUm`, a run that cleans the slide first
 */
export function progressOf(event, { workingUm = null } = {}) {
  const weight = workingUm ? STAGE_WEIGHT_RAW : STAGE_WEIGHT;
  const index = STAGE_ORDER.indexOf(event.stage);
  if (index < 0 || !(event.stage in weight)) return null;
  const before = STAGE_ORDER.slice(0, index).reduce((a, k) => a + (weight[k] ?? 0), 0);
  const inStage = event.state === "done" ? 1 : event.type === "progress" ? Math.max(0, Math.min(1, event.fraction ?? 0)) : 0;
  let text;
  if (event.stage === "cleanslide") text = `Cleaning the slide at ${Number(workingUm.toFixed(2))} µm (cleanslide)`;
  else text = `${STAGE_TEXT[event.stage]} (${event.stage === "export" ? "export" : `step ${event.stage}`})`;
  if (event.stage === "1B" && event.pass) text += `, ${event.pass} pass`;
  if (event.stage === "1D" && Number.isInteger(event.level)) text += `, level ${event.level}`;
  return { text, fraction: Math.min(1, before + weight[event.stage] * inStage) };
}

/**
 * The run log's cleanslide record: whether the engine cleaned a raw slide, with which threshold,
 * at which pixel sizes, where the crop lies on the raw slide and how long it took.
 */
export function cleanslideRecord(settings, info, seconds) {
  if (!settings.cleanslide) return { enabled: false };
  return {
    enabled: true,
    version: CLEANSLIDE_VERSION,
    backgroundThreshold: info?.info?.background_threshold ?? settings.cleanslide.backgroundThreshold,
    backgroundThresholdRequested: settings.cleanslide.backgroundThreshold,
    inputPixelSizeUm: info?.raw_pixel_size_um ?? settings.pixelSizeUm[0],
    workingPixelSizeUm: info?.working_pixel_size_um ?? null,
    boxFactor: info?.factor ?? null,
    cropOriginXy: info?.raw_crop_origin_xy ?? null,
    sourceShapeHw: info?.raw_shape_hw ?? null,
    cleanShapeHw: info?.clean_shape_hw ?? null,
    measurements: info?.info ?? null,
    elapsedSec: seconds ?? null,
  };
}

/**
 * The run log: everything needed to compare this run with a container run of the same section.
 * @param {object} p
 */
export function runLog({ app, engine, form, exportMeta, out, gridName, gridSha256, workers, environment, memory, inputs, quality = null }) {
  const settings = engineSettings(form);
  const [patch, hStride, mStride] = out.stage2.chosen;
  const cleanslide = cleanslideRecord(settings, out.cleanslide, out.timings?.cleanslide);
  return {
    format: "histo2mri browser run log",
    formatVersion: 1,
    createdUtc: new Date().toISOString(),
    app,
    reference: { histo2mri: `v${engine.reference ?? REFERENCE_VERSION}`, engine: engine.engine ?? null, backend: "WebAssembly (CPU, SIMD128)" },
    inputs,
    settings: { ...settings, mirrored: isMirrored(form.flip), labels: exportMeta.labels },
    cleanslide,
    exportMeta: { ...exportMeta, labels: undefined, ...(cleanslide.enabled ? { cropOriginXy: cleanslide.cropOriginXy, sourceShapeHw: cleanslide.sourceShapeHw } : {}) },
    results: {
      scale: { chosen: out.stage2.best_scale, score: out.stage2.best_score, scores: out.stage2.scale_scores },
      patchConfig: { patch, histologyStride: hStride, mriStride: mStride, ranking: out.stage2.ranking },
      zCenter: out.stage2.z_center,
      fineZWindow: out.stage2.fine_z,
      matches: { fine: out.stage2.n_fine, clean: out.stage2.n_clean, cleanPositions: out.stage2.clean },
      plane: {
        tiltDeg: out.stage3.tilt_deg,
        canvas: out.stage3.canvas,
        inPlaneKept: out.stage3.inplane_kept,
        adaptiveThreshold: out.stage3.adaptive_thresh,
        clampVox: out.stage3.clamp_vox,
        initialFolds: out.stage3.folds,
        warnings: out.stage3.warnings,
      },
      refinement: { foldingPct: out.stage4?.fold_pct ?? null, calls: out.stage4?.n_calls ?? null, blocks: out.stage4?.blocks ?? [] },
      ...(quality ? { quality } : {}),
      transformGrid: { name: gridName, bytes: out.transformGrid?.byteLength ?? 0, sha256: gridSha256 },
    },
    timingsSeconds: out.timings,
    workers,
    memory: { ...out.memory, ...memory },
    environment,
  };
}
