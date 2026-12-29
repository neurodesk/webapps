// The fit workflow the web app and the lcmodel command line share: the loaded
// input, the basis set and fit range each dataset gets, FID-A preprocessing and
// the LCModel fit of one dataset, and the files a fit is saved as. FID-A and
// LCModel run behind an injected engine: the app's worker, or the module
// loaded in Node. Everything else here is pure.
import packageJson from "../package.json" with { type: "json" };
import { assessBasis, parseBasisHeader, recommendBasis, sequenceFamily } from "./basis-select.js";
import {
  analyzeFmrsWindows,
  buildFmrsBins,
  buildFmrsReport,
  classifyWindowQc,
  fitDynamicSpectralGlm,
  fmrsStatsCsv,
  fmrsTimeCourseCsvLong,
  fmrsTimeCourseCsvWide,
  fmrsTransientsCsv,
} from "./fmrs.js";
import { STATUS, fileStem, groupRecord, planBases, uniqueNames } from "./group.js";
import { FILES, buildControl, concentrationsCsv, explainDiagnostic, fillGaps, parseCoord, parseTable, presentRows } from "./lcmodel-io.js";
import { detectWaterDominatedSpectrum, diagnoseIgnoredFile, parseRaw } from "./inputs.js";
import { buildReport } from "./report.js";
import { computeErrorBudget, errorBudgetCsv, summarizePairedJackknife } from "./error-budget.js";

/** The basis choice for a user's own .BASIS file. */
export const CUSTOM = "custom";

/**
 * @typedef {{
 *   process(index: number, options: object): Promise<{lcmodel: object, report: object, spectrum?: object, unprocessed?: object, editOff?: object}>,
 *   fit(request: {control: string, files: Record<string, string>, basis: {name: string, library?: object, text?: string}, fdate: string}): Promise<{outputs: Record<string, string>}>,
 * }} Engine  FID-A preprocessing of a loaded dataset, and an LCModel run with
 *   a library basis set (`basis.library`, which the engine fetches and checks)
 *   or a supplied one (`basis.text`).
 *
 * @typedef {{library: object[], custom: {name: string, text: string, header: object, sha256?: string}|null}} Bases
 *
 * @typedef {{
 *   preprocessing: {removeBadAverages: boolean, badAverageSd?: number, driftCorrection: boolean, phaseAndReference: boolean},
 *   scaleWater: boolean, ecc: boolean, range: [number|null, number|null]|null,
 *   mmModel: "co-edited"|"none", lineBroadening: "widened"|"lcmodel",
 * }} Settings  A null `range` (or end) means each dataset's default.
 */

/** Versions a report names; `app` is the program running the fit. */
export function reportVersions(app) {
  return {
    app,
    lcmodel: `6.3-1N, Rust port (@neurodesk/lcmodel ${packageJson.version})`,
    quest: `QUEST time-domain (@neurodesk/lcmodel ${packageJson.version})`,
    fida: `Rust port (@neurodesk/lcmodel ${packageJson.version})`,
  };
}

/** Fit settings from the automation parameters (automation.json, parameters.json). */
export function settingsFrom(p = {}) {
  return {
    fitMethod: p.fitMethod ?? "lcmodel",
    quest: {
      background: p.questBackground ?? "subtract",
      truncationMs: p.questTruncationMs ?? 25,
      removeWater: p.questRemoveWater ?? true,
      maxShiftPpm: p.questMaxShiftPpm ?? 0.05,
      maxDampHz: p.questMaxDampHz ?? 5,
    },
    preprocessing: {
      pipeline: p.preprocessingPipeline ?? "fida",
      mcUndoPhaseCycling: p.mcUndoPhaseCycling ?? false,
      eddyCurrentCorrection: p.eddyCurrentCorrection ?? true,
      removeBadAverages: p.removeBadAverages ?? true,
      badAverageSd: p.badAverageSd > 0 ? p.badAverageSd : undefined,
      driftCorrection: p.driftCorrection ?? true,
      phaseAndReference: p.phaseAndReference ?? true,
    },
    scaleWater: p.waterScaling ?? true,
    ecc: p.eddyCurrentCorrection ?? true,
    range: p.ppmStart == null && p.ppmEnd == null ? null : [p.ppmStart ?? null, p.ppmEnd ?? null],
    mmModel: p.macromoleculeModel ?? "co-edited",
    lineBroadening: p.lineBroadening ?? "widened",
    simulateMacromolecules: p.simulateMacromolecules ?? true,
    baselineStiffness: p.baselineStiffness > 0 ? p.baselineStiffness : null,
    baselineSelection: p.baselineSelection ?? "fixed",
    errorBudget: p.errorBudget ?? "off",
    placementSdMm: p.placementSdMm ?? 1,
  };
}

/** A user's own .BASIS file. */
export function parseCustomBasis(name, text) {
  const header = parseBasisHeader(text);
  if (!header.metabolites.length) throw new Error(`${name} is not an LCModel .BASIS file.`);
  return { name, text, header };
}

// ---------------------------------------------------------------------------
// The loaded input
// ---------------------------------------------------------------------------

/**
 * An LCModel .RAW (with an optional .H2O), fitted without preprocessing. Its
 * acquisition numbers come from its $SEQPAR block or an LCMODL control file.
 */
export function rawInput({ name, text, waterName = null, water = null, control = null }) {
  const raw = parseRaw(text);
  if (water && parseRaw(water).points !== raw.points) throw new Error("The water .RAW file has a different number of points from the spectrum.");
  const header = {
    hzpppm: raw.hzpppm ?? control?.hzpppm ?? null,
    teMs: raw.teMs ?? control?.teMs ?? null,
    deltat: raw.deltat ?? control?.deltat ?? null,
    sequence: raw.sequence,
  };
  return { kind: "raw", name, waterName, text, water, points: raw.points, header };
}

/** "20 × 20 × 20 mm at -28.7, 77.7, 67.6 mm (RAS), from <header fields>" */
export function describeVoxel(voxel) {
  const size = voxel.sizeMm.map((v) => Number(v.toFixed(1))).join(" × ");
  const centre = voxel.centerMm.map((v) => v.toFixed(1)).join(", ");
  return `${size} mm at ${centre} mm (RAS), from ${voxel.source}`;
}

export function acquisitionMessage(name, header) {
  const sequence = String(header.sequence ?? "").trim();
  const facts = [
    sequence && `sequence ${sequence}`,
    header.fieldT && `${header.fieldT.toFixed(2)} T`,
    header.hzpppm && `${header.hzpppm} MHz`,
    header.teMs && `TE ${Number(header.teMs.toFixed(2))} ms`,
    header.tmMs && `TM ${Number(header.tmMs.toFixed(2))} ms`,
    header.trMs && `TR ${Number(header.trMs.toFixed(2))} ms`,
    header.deltat && `dwell time ${Number((header.deltat * 1000).toPrecision(6))} ms`,
  ].filter(Boolean).join(", ");
  return { text: `${name}: ${facts || "acquisition parameters unavailable"}`, level: "info" };
}

/**
 * What loading found, as log lines ({ text, level }): files that failed or
 * were skipped (a skipped folder once, not once per file), unpaired water
 * references, and for each dataset the parameters the fit will rely on and
 * where its voxel is, or why it has none.
 */
export function loadMessages(loaded, fileHeaders = null) {
  const lines = [];
  for (const e of loaded.errors) lines.push({ text: `${e.file}: ${e.error}`, level: "warning" });
  const skipped = new Map();
  for (const e of loaded.ignored) {
    const info = fileHeaders instanceof Map ? fileHeaders.get(e.file) : fileHeaders?.[e.file];
    const reason = diagnoseIgnoredFile(e.file, e.reason, info);
    const folder = e.file.includes("/")
      ? e.file.slice(0, e.file.lastIndexOf("/") + 1)
      : reason.startsWith("DICOM without Siemens spectroscopy data") ? "" : e.file;
    const key = `${folder}\0${reason}`;
    const entry = skipped.get(key) ?? { folder, reason, count: 0 };
    entry.count += 1;
    skipped.set(key, entry);
  }
  for (const { folder, reason, count } of skipped.values()) lines.push({ text: `${folder || "Selected folder"}${count > 1 ? ` (${count} files)` : ""}: ${reason}`, level: "info" });
  for (const name of loaded.unpairedWater ?? []) lines.push({ text: `${name}: a water reference with no spectrum to pair it with`, level: "warning" });
  for (const d of loaded.datasets) {
    const h = d.header ?? {};
    const message = acquisitionMessage(d.name, h);
    const voxel = h.voxel ? `voxel ${describeVoxel(h.voxel)}` : h.voxelNote ? `no voxel: ${h.voxelNote}` : "voxel position unavailable";
    lines.push({ text: `${message.text}; ${voxel}`, level: h.voxelNote ? "warning" : "info" });
  }
  return lines;
}

/** The datasets FID-A read, labelled so that subjects in their own folders stay apart. */
export function fidaInput(loaded) {
  const labels = uniqueNames(loaded.datasets);
  loaded.datasets.forEach((d, k) => {
    d.label = labels[k];
  });
  return { kind: "fida", datasets: loaded.datasets, index: 0, loadErrors: loaded.errors };
}

/**
 * The spectrometer frequency (MHz) and dwell time (ms) a .RAW is fitted with:
 * the given ones, else its own. The dwell time is kept to six digits in ms, as
 * the app's field shows it.
 */
export function rawAcquisition(input, { frequencyMHz, dwellTimeMs } = {}) {
  const header = input.header;
  const dwellMs = dwellTimeMs ?? (header.deltat ? +(header.deltat * 1000).toPrecision(6) : null);
  const hzpppm = frequencyMHz ?? header.hzpppm;
  return { hzpppm: hzpppm > 0 ? hzpppm : null, deltat: dwellMs > 0 ? dwellMs / 1000 : null };
}

/**
 * Edited MEGA-PRESS data: LCModel fits their difference spectrum. GE and
 * Philips files do not say; FID-A compares alternate transients
 * (header.editing), and `editOverride` holds the user's reading. A .RAW is a
 * difference spectrum when its $SEQPAR names MEGA-PRESS or the user says so.
 */
export function isEdited(input, k) {
  if (input?.kind === "raw") return input.editOverride ?? sequenceFamily(input.header.sequence) === "MEGA-PRESS";
  if (input?.kind !== "fida") return false;
  const ds = input.datasets[k];
  if (ds.header.editing) return ds.editOverride ?? ds.header.editing.detected;
  return ds.header.family === "MEGA-PRESS";
}

/**
 * The automation's `edited` parameter: the reading of GE and Philips
 * transients, and whether a .RAW is a difference spectrum.
 */
export function applyEditing(input, edited) {
  if (typeof edited !== "boolean") return;
  if (input.kind === "raw") input.editOverride = edited;
  else for (const ds of input.datasets) if (ds.header.editing) ds.editOverride = edited;
}

export function datasetLabel(input, k) {
  return input.kind === "raw" ? input.name : input.datasets[k].label;
}

export function describeDataset(input, k) {
  if (input.kind === "raw") return `${input.name} (LCModel .RAW, ${input.points} points)`;
  const ds = input.datasets[k];
  return `${ds.label} (${ds.format})`;
}

/** What the basis set is matched against, for dataset `k`. */
export function headerFor(input, k, acquisition) {
  if (input.kind === "raw") {
    const named = input.header.sequence;
    const sequence = isEdited(input, k) ? "MEGA-PRESS" : sequenceFamily(named) === "MEGA-PRESS" ? null : named;
    return { hzpppm: acquisition.hzpppm, teMs: input.header.teMs, sequence };
  }
  const ds = input.datasets[k];
  const sequence = isEdited(input, k) ? "MEGA-PRESS" : ds.header.family || ds.header.sequence;
  return { hzpppm: ds.header.hzpppm, teMs: ds.header.teMs, tmMs: ds.header.tmMs ?? null, sequence };
}

// ---------------------------------------------------------------------------
// Basis set and fit range
// ---------------------------------------------------------------------------

/**
 * Fit ranges, ppm. With the co-edited macromolecule model a MEGA-PRESS
 * difference spectrum is fitted down to 0.5 ppm (buildControl leaves out
 * 1.2-1.95 ppm) so that the co-edited MM at 0.915 ppm constrains MM3co under
 * GABA (Zöllner et al. 2022); without it, LCModel's mega-press-3 preset
 * range, 4.2 to 1.95 ppm.
 */
export const RANGES = Object.freeze({ plain: ["4.0", "0.2"], "co-edited": ["4.2", "0.5"], none: ["4.2", "1.95"] });

/**
 * The macromolecule model a MEGA-PRESS fit with basis `choice` uses: the
 * requested `model`, except that MM-suppressed editing leaves no co-edited MM
 * to model and a user's own basis that already has an MM3co spectrum must not
 * get a second one.
 */
export function macromoleculeModel(choice, model, bases) {
  if (bases.library.find((b) => b.id === choice)?.mmSuppressed) return "none";
  if (choice === CUSTOM && bases.custom?.header.metabolites.some((m) => /^MM3/i.test(m))) return "none";
  return model;
}

/** The default fit range of dataset `k` fitted with basis `choice`, as the app's fields show it. */
export function defaultRangeText(input, k, choice, model, bases) {
  return isEdited(input, k) ? RANGES[macromoleculeModel(choice, model, bases)] : RANGES.plain;
}

/** The fit range fields still hold one of the defaults. */
export function rangeUntouched([start, end]) {
  return Object.values(RANGES).some((r) => r[0] === start && r[1] === end);
}

/** `choice` for these data, or an error saying why it does not fit them. */
export function checkBasis(header, choice, bases) {
  const basis = choice === CUSTOM ? { id: CUSTOM, ...bases.custom.header } : bases.library.find((b) => b.id === choice);
  if (!basis) throw new Error("No usable basis set for these data; supply a .BASIS file.");
  const assessment = assessBasis(header, basis);
  if (assessment.level === "error") throw new Error(`Basis set ${choice} does not fit these data: ${assessment.notes.map((n) => n.text).join(" ")}`);
  return assessment;
}

/**
 * The basis set one dataset is fitted with: the user's own, the requested
 * library set, or the recommended one.
 */
export function chooseBasis(input, k, { basisSet = "auto", bases, acquisition }) {
  const header = headerFor(input, k, acquisition);
  let choice;
  if (bases.custom) choice = CUSTOM;
  else if (basisSet !== "auto") choice = basisSet;
  else choice = recommendBasis(header, bases.library)?.basis.id;
  checkBasis(header, choice, bases);
  return choice;
}

/**
 * Which basis set each dataset of a group run gets (group.js planBases).
 * `explicit`: the choice was requested, not left at the recommendation.
 */
export function planGroup(input, { choice, explicit, bases, acquisition }) {
  const chosen = bases.library.find((b) => b.id === choice);
  const datasets = input.datasets.map((_, k) => {
    const header = headerFor(input, k, acquisition);
    return {
      recommended: recommendBasis(header, bases.library)?.basis.id ?? null,
      choiceUsable: Boolean(chosen) && assessBasis(header, chosen).usable,
    };
  });
  const selectedRecommendation = explicit ? null : datasets[input.index].recommended;
  const plan = planBases({ choice, custom: choice === CUSTOM, selectedRecommendation, datasets });
  const label = choice === CUSTOM ? `your basis set ${bases.custom.name}` : chosen?.label;
  plan.description = plan.mode === "custom" || plan.mode === "chosen"
    ? `Every dataset is fitted with ${label}.`
    : plan.overridden
      ? `${label} does not suit every dataset, so each is fitted with its recommended basis set.`
      : "Each dataset is fitted with its recommended basis set.";
  return plan;
}

/** The engine's basis input and the report's description of it. */
export async function basisFor(choice, bases) {
  if (choice === CUSTOM) {
    const custom = bases.custom;
    custom.sha256 ??= await sha256Hex(custom.text);
    return {
      job: { name: FILES.basis, text: custom.text },
      info: { id: CUSTOM, label: `Your basis set: ${custom.name}`, file: custom.name, sha256: custom.sha256 },
    };
  }
  const basis = bases.library.find((b) => b.id === choice);
  if (!basis) throw new Error("No usable basis set for these data; supply a .BASIS file.");
  return {
    job: { name: FILES.basis, library: basis.library },
    info: { id: basis.id, label: basis.label, file: basis.library.url, sha256: basis.library.sha256 },
  };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------

function preprocessingOptions(input, k, preprocessing, ecc = true) {
  const { pipeline, mcUndoPhaseCycling, eddyCurrentCorrection, ...fidaFields } = preprocessing ?? {};
  const isMrSpectros = pipeline === "mr-spectros" || pipeline === "mr-spectros-mc";
  return {
    ...fidaFields,
    ...(isMrSpectros ? {
      preprocessingPipeline: pipeline,
      mcUndoPhaseCycling: Boolean(mcUndoPhaseCycling),
      eddyCurrentCorrection: eddyCurrentCorrection ?? ecc,
    } : {}),
    edited: input.datasets[k].header.editing ? isEdited(input, k) : undefined,
  };
}

/** FID-A / MR_spectroS report as one log line. */
export function summarizeReport(r) {
  const parts = [];
  if (typeof r.pipeline === "string" && (r.pipeline.startsWith("mr-spectros") || r.pipeline.startsWith("mr_spectros"))) {
    parts.push(r.is_mc || r.isMc ? "MR_spectroS MC" : "MR_spectroS");
    const rf = r.mc_rescale?.factor ?? r.mcRescaleFactor;
    if (rf != null) parts.push(`r=${rf.toFixed(4)}`);
    if (r.ecc_applied ?? r.eccApplied) parts.push("per-coil ECC");
    const passes = r.hsvd?.passes ?? r.hsvdPasses ?? 0;
    if (passes > 0) parts.push(`${passes}× HSVD`);
    if (r.reverse_mc_bin != null || r.reverseMcApplied) parts.push("ReverseMC");
  }
  const rm = r.rm_bad_averages;
  if (rm) parts.push(`${rm.averages_before - rm.averages_after} of ${rm.averages_before} averages removed`);
  if (r.drift?.total_freq_drift != null) parts.push(`drift ${r.drift.total_freq_drift.toFixed(2)} Hz`);
  if (r.snr != null) parts.push(`SNR ${Math.round(r.snr)}`);
  const lw = r.linewidth_naa ?? r.linewidthHz;
  if (lw != null) parts.push(`NAA linewidth ${lw.toFixed(1)} Hz`);
  return parts.join(", ") || r.pipeline;
}

/** Spectral fit curves as CSV for QUEST downloads (ppm, data, fit, background, residual, and fitted metabolites). */
export function fitCurvesCsv(coord) {
  const mets = coord?.metabolites ?? [];
  const header = ["ppm", "data", "fit", "background", "residual", ...mets.map((m) => m.name)];
  const cell = (v) => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.map(cell).join(",")];
  const ppm = coord?.ppm ?? [];
  for (let i = 0; i < ppm.length; i += 1) {
    const d = coord.data[i];
    const f = coord.fit[i];
    const bg = coord.background[i] ?? 0;
    const res = Number((d - f).toFixed(6));
    const metVals = mets.map((m) => Number(((m.curve[i] ?? 0) - bg).toFixed(6)));
    lines.push([ppm[i], d, f, bg, res, ...metVals].join(","));
  }
  return `${lines.join("\n")}\n`;
}

/** Shared fitter dispatch for both LCModel and QUEST time-domain fitting. */
async function fitWithMethod(engine, { lcm, label, title, choice, range, settings, bases, generated, onStep = () => {}, log = () => {} }) {
  const method = settings.fitMethod ?? "lcmodel";
  const water = settings.scaleWater && Boolean(lcm.h2o);
  const basis = await basisFor(choice, bases);

  if (method === "quest") {
    if (lcm.edited) {
      throw new Error("QUEST time-domain fitting supports unedited spectra only; switch to LCModel for MEGA-PRESS difference spectra.");
    }
    if (typeof engine.fitTimeDomain !== "function") {
      throw new Error("This engine does not support QUEST time-domain fitting.");
    }
    const q = settings.quest ?? {};
    const effectiveEcc = Boolean(settings.ecc) && !lcm.eccApplied;
    const effectiveRemoveWater = (q.removeWater ?? true) && !lcm.hsvdApplied;
    onStep("Fitting in time domain (QUEST)…");
    const out = await engine.fitTimeDomain({
      basis: basis.job,
      request: {
        raw: lcm.raw,
        h2o: water ? lcm.h2o : null,
        hzpppm: lcm.hzpppm,
        deltat: lcm.deltat,
        ppmStart: range[0],
        ppmEnd: range[1],
        scaleWater: water,
        ecc: effectiveEcc,
        background: q.background ?? "subtract",
        truncationMs: q.truncationMs ?? 25,
        removeWater: effectiveRemoveWater,
        maxShiftPpm: q.maxShiftPpm ?? 0.05,
        maxDampHz: q.maxDampHz ?? 5,
      },
    });
    if (out?.error) throw new Error(out.error);
    const coord = out.coord;
    for (const d of coord.diagnostics ?? []) {
      log(`QUEST, ${label}: ${d}`, /limit|too small|error|warning/i.test(d) ? "warning" : "info");
    }
    return {
      basis: basis.info,
      fit: {
        method: "quest",
        coord,
        table: null,
        outputs: null,
        control: null,
        questParameters: out.parameters,
        lcm,
        water: Boolean(out.waterScaled),
        eccApplied: Boolean(out.parameters?.eddyCurrentCorrection),
        rows: presentRows(out.rows ?? []),
        ratioTo: out.ratioTo || null,
        unit: out.unit ?? (water ? "mM" : "a.u."),
        range: out.range ?? range,
        macromoleculeModel: null,
        lineBroadening: null,
      },
    };
  }

  const mmModel = lcm.edited ? macromoleculeModel(choice, settings.mmModel, bases) : null;
  // MEGA-PRESS keeps LCModel's own line-broadening prior.
  const lineBroadening = lcm.edited ? "lcmodel" : settings.lineBroadening;
  // If MR_spectroS already ran per-coil ECC, do not apply a second ECC inside LCModel.
  const effectiveEcc = Boolean(settings.ecc) && !lcm.eccApplied;
  const files = { [FILES.raw]: lcm.raw };
  if (water) files[FILES.h2o] = lcm.h2o;

  const makeControl = (dkntmn) => buildControl({
    nunfil: lcm.nunfil,
    deltat: lcm.deltat,
    hzpppm: lcm.hzpppm,
    teMs: lcm.teMs,
    water,
    ecc: effectiveEcc,
    ppmStart: range[0],
    ppmEnd: range[1],
    title,
    sptype: lcm.edited ? "mega-press-3" : "",
    coEditedMM: mmModel === "co-edited",
    lineBroadening,
    simulateMacromolecules: lcm.edited ? true : (settings.simulateMacromolecules ?? true),
    baselineStiffness: lcm.edited ? null : dkntmn,
  });

  let control;
  let out;
  let baselineSweep = null;
  if (!lcm.edited && settings.baselineSelection === "maic") {
    const dkCandidates = [0.15, 0.25, 0.4, 0.6, 1.0, 1.5, 2.5, 4.0];
    const sweepRows = [];
    let best = null;
    for (let i = 0; i < dkCandidates.length; i += 1) {
      const dk = dkCandidates[i];
      onStep(`mAIC baseline sweep (${i + 1}/${dkCandidates.length}, dkntmn=${dk})…`);
      const candControl = makeControl(dk);
      try {
        const candOut = await engine.fit({ control: candControl, files, basis: basis.job, fdate: generated.toString() });
        const diag = candOut.baselineDiagnostics;
        if (diag && Number.isFinite(diag.maic)) {
          const row = { dkntmn: dk, ...diag };
          sweepRows.push(row);
          if (!best || diag.maic < best.diag.maic) {
            best = { dk, control: candControl, out: candOut, diag };
          }
        }
      } catch (err) {
        log(`mAIC sweep dkntmn=${dk} skipped: ${err.message}`, "warning");
      }
    }
    if (!best) throw new Error("mAIC baseline sweep failed on all candidate stiffness values.");
    control = best.control;
    out = best.out;
    baselineSweep = {
      criterion: "mAIC (Borbath et al. 2021, m=17)",
      selectedDkntmn: best.dk,
      selectedEd: best.diag.baselineEd,
      selectedEdPerPpm: best.diag.baselineEdPerPpm,
      selectedMaic: best.diag.maic,
      candidates: sweepRows,
    };
    log(
      `mAIC baseline selection, ${label}: dkntmn=${best.dk} ppm (ED=${best.diag.baselineEd.toFixed(2)}, ${best.diag.baselineEdPerPpm.toFixed(2)} ED/ppm, mAIC=${best.diag.maic.toFixed(4)})`,
    );
  } else {
    control = makeControl(settings.baselineStiffness ?? null);
    onStep("Fitting with LCModel…");
    out = await engine.fit({ control, files, basis: basis.job, fdate: generated.toString() });
  }
  const parsed = parseCoord(out.outputs[FILES.coord] ?? "");
  const coord = { ...parsed, gaps: fillGaps(parsed, lcm.raw, lcm) };
  const tableText = out.outputs[FILES.table] ?? "";
  const table = parseTable(tableText);
  const rows = presentRows(table.rows.length ? table.rows : coord.rows);
  if (out.stdErrors || out.concentrations) {
    for (const r of rows) {
      if (out.stdErrors && Number.isFinite(out.stdErrors[r.name])) r.stdError = out.stdErrors[r.name];
      if (out.concentrations && Number.isFinite(out.concentrations[r.name])) r.concentrationExact = out.concentrations[r.name];
    }
  }
  const basisTeMs = choice === CUSTOM ? bases.custom?.header?.teMs : bases.library.find((b) => b.id === choice)?.teMs;
  for (const d of coord.diagnostics) {
    const text = explainDiagnostic(d, { dataTeMs: lcm.teMs, basisTeMs });
    log(`LCModel, ${label}: ${text}`, /ERROR|FATAL|ILLOGICAL|warning/i.test(d) ? "warning" : "info");
  }
  return {
    basis: basis.info,
    fit: {
      method: "lcmodel",
      coord,
      table: tableText,
      outputs: out.outputs,
      control,
      lcm,
      water,
      eccApplied: Boolean((water && effectiveEcc) || lcm.eccApplied),
      rows,
      ratioTo: table.ratioTo ?? coord.ratioTo,
      unit: water ? "mM" : "a.u.",
      range,
      macromoleculeModel: mmModel,
      lineBroadening,
      baselineDiagnostics: out.baselineDiagnostics ?? null,
      baselineSweep,
    },
  };
}

/**
 * Preprocess (FID-A) and fit (LCModel or QUEST) dataset `k` with basis `choice`
 * over `range` ([start, end] ppm).
 * @param {Engine} engine
 * @returns a fitted entry; throws when either step fails.
 */
export async function fitDataset(engine, { input, index: k, choice, range, settings, bases, acquisition, generated = new Date(), onStep = () => {}, log = () => {} }) {
  const name = datasetLabel(input, k);
  let fida = null;
  let lcm;
  if (input.kind === "fida") {
    const ppName = settings.preprocessing.pipeline === "mr-spectros-mc"
      ? "Preprocessing with MR_spectroS (MC)…"
      : settings.preprocessing.pipeline === "mr-spectros"
        ? "Preprocessing with MR_spectroS…"
        : "Preprocessing with FID-A…";
    onStep(ppName);
    fida = await engine.process(k, preprocessingOptions(input, k, settings.preprocessing, settings.ecc));
    const waterWarn = detectWaterDominatedSpectrum(fida.lcmodel?.raw ? fida.lcmodel : fida.spectrum);
    if (waterWarn) {
      fida.report.warnings = [...(fida.report.warnings ?? []), waterWarn];
    }
    for (const w of fida.report.warnings ?? []) log(`${name}: ${w}`, "warning");
    for (const w of fida.lcmodel.warnings ?? []) log(`${name}: ${w}`, "warning");
    const prefix = typeof fida.report.pipeline === "string" && fida.report.pipeline.startsWith("mr_spectros") ? "MR_spectroS" : "FID-A";
    log(`${prefix}, ${name}: ${summarizeReport(fida.report)}`);
    lcm = fida.lcmodel;
  } else {
    const message = acquisitionMessage(input.name, { ...input.header, ...acquisition });
    log(message.text, message.level);
    lcm = { raw: input.text, h2o: input.water, nunfil: input.points, deltat: acquisition.deltat, hzpppm: acquisition.hzpppm, teMs: input.header.teMs, edited: isEdited(input, k) };
  }
  const fitted = await fitWithMethod(engine, {
    lcm,
    label: name,
    title: describeDataset(input, k),
    choice,
    range,
    settings,
    bases,
    generated,
    onStep,
    log,
  });
  return {
    index: k,
    status: STATUS.fitted,
    generated,
    basis: fitted.basis,
    processed: fida,
    fit: fitted.fit,
  };
}

/**
 * Fit dataset `k` with basis `basisId` and the run's settings: each end of the
 * fit range the settings leave open takes the dataset's default.
 */
export async function fitPlanned(engine, { input, index: k, basisId, settings, bases, acquisition, onStep, log }) {
  if (!basisId) throw new Error("No library basis set suits these data; supply a .BASIS file simulated for them.");
  if (basisId === CUSTOM) {
    const a = assessBasis(headerFor(input, k, acquisition), { id: CUSTOM, ...bases.custom.header });
    if (!a.usable) throw new Error(`Your basis set does not suit these data: ${a.notes.map((note) => note.text).join(" ")}`);
  }
  const [start, end] = defaultRangeText(input, k, basisId, settings.mmModel, bases).map(Number);
  const range = [settings.range?.[0] ?? start, settings.range?.[1] ?? end];
  return fitDataset(engine, { input, index: k, choice: basisId, range, settings, bases, acquisition, onStep, log });
}

export function failedEntry(k, error, basisId) {
  return { index: k, status: STATUS.failed, error: error.message, basis: basisId ? { id: basisId } : null, generated: new Date() };
}

/**
 * Compute end-to-end per-step error propagation for a completed single-voxel fit.
 * Returns `null` when `settings.errorBudget` is `"off"` (leaving all outputs byte-identical).
 * When `tier === "full"`, also runs paired delete-group transient jackknife (when raw
 * transients are available) and discrete signed method sensitivity checks.
 */
export async function computeFitErrorBudget(engine, {
  entry,
  input,
  settings,
  bases,
  placement = null,
  manualFractionSd = null,
  generated = new Date(),
  signal,
  onStep = () => {},
  log = () => {},
}) {
  const tier = settings?.errorBudget ?? "off";
  if (tier === "off" || !entry?.fit) return null;
  const f = entry.fit;
  const k = entry.index;
  const choice = entry.basis?.id;
  const range = f.range ?? [4.0, 0.2];
  let jackknife = null;
  let preprocessingAvailable = false;
  let preprocessingReason = null;
  const methodSensitivities = [];

  if (tier === "full") {
    if (input?.kind === "fida" && typeof engine?.jackknifeTransients === "function") {
      signal?.throwIfAborted();
      try {
        onStep("Error propagation: paired transient jackknife…");
        const jkRes = await engine.jackknifeTransients(k, preprocessingOptions(input, k, settings.preprocessing), 8);
        if (jkRes?.available && jkRes.replicates?.length >= 2) {
          preprocessingAvailable = true;
          const fittedReplicates = [];
          let failedGroups = jkRes.droppedGroups ?? 0;
          for (let i = 0; i < jkRes.replicates.length; i += 1) {
            signal?.throwIfAborted();
            const rep = jkRes.replicates[i];
            onStep(`Error propagation: fitting jackknife group ${i + 1} of ${jkRes.replicates.length}…`);
            try {
              const fullFit = await fitWithMethod(engine, {
                lcm: { ...f.lcm, raw: rep.fullRaw },
                label: `${datasetLabel(input, k)} [jk-full-${i}]`,
                title: `Jackknife full ${i}`,
                choice,
                range,
                settings,
                bases,
                generated,
              });
              const frozenFit = await fitWithMethod(engine, {
                lcm: { ...f.lcm, raw: rep.frozenRaw },
                label: `${datasetLabel(input, k)} [jk-frozen-${i}]`,
                title: `Jackknife frozen ${i}`,
                choice,
                range,
                settings,
                bases,
                generated,
              });
              const exactOf = (r) => (Number.isFinite(r.concentrationExact) ? r.concentrationExact : r.concentration);
              fittedReplicates.push({
                dropped: rep.dropped,
                full: Object.fromEntries(fullFit.fit.rows.map((r) => [r.name, exactOf(r)])),
                frozen: Object.fromEntries(frozenFit.fit.rows.map((r) => [r.name, exactOf(r)])),
              });
            } catch (repErr) {
              if (repErr?.name === "AbortError") throw repErr;
              failedGroups += 1;
              log(`Jackknife group ${i + 1} skipped: ${repErr.message}`, "warning");
            }
          }
          if (fittedReplicates.length >= 2) {
            jackknife = summarizePairedJackknife(fittedReplicates, {
              requestedGroups: jkRes.requestedGroups ?? jkRes.replicates.length,
              droppedGroups: failedGroups,
              includesCoilWeightEstimation: jkRes.includesCoilWeightEstimation,
            });
          } else {
            preprocessingReason = "Fewer than two jackknife delete-groups fitted cleanly.";
          }
        } else {
          preprocessingReason = jkRes?.reason ?? "Individual transients are not available for paired jackknife.";
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        preprocessingReason = `Paired transient jackknife failed (${err.message}); analytic budget still reported.`;
        log(preprocessingReason, "warning");
      }
    } else {
      preprocessingReason = "Pre-averaged .RAW input: individual transients are not available.";
    }

    // Discrete signed method sensitivity (separate from quadrature variance).
    if (!f.lcm?.edited && engine && choice) {
      signal?.throwIfAborted();
      try {
        const exactOf = (r) => (Number.isFinite(r.concentrationExact) ? r.concentrationExact : r.concentration);
        if (f.method === "quest") {
          onStep("Error propagation: QUEST truncation sensitivity…");
          const curTrunc = settings.quest?.truncationMs ?? 25;
          const altTrunc = curTrunc >= 25 ? 15 : 35;
          const altSettings = { ...settings, quest: { ...settings.quest, truncationMs: altTrunc } };
          const altFit = await fitWithMethod(engine, {
            lcm: f.lcm,
            label: `${datasetLabel(input, k)} [trunc-${altTrunc}ms]`,
            title: `QUEST truncation ${altTrunc} ms`,
            choice,
            range,
            settings: altSettings,
            bases,
            generated,
          });
          const altMap = new Map(altFit.fit.rows.map((r) => [r.name, exactOf(r)]));
          const deltas = {};
          for (const r of f.rows) {
            const baseC = exactOf(r);
            const altC = altMap.get(r.name);
            if (baseC > 0 && r.sdPercent <= 25 && Number.isFinite(altC)) {
              deltas[r.name] = Number((((altC - baseC) / baseC) * 100).toFixed(2));
            }
          }
          if (Object.keys(deltas).length) {
            methodSensitivities.push({
              id: "questTruncation",
              label: `QUEST truncation window (${altTrunc} ms vs ${curTrunc} ms)`,
              deltasPercent: deltas,
            });
          }
        } else {
          onStep("Error propagation: LCModel line-broadening sensitivity…");
          const curLb = f.lineBroadening ?? "widened";
          const altLb = curLb === "widened" ? "lcmodel" : "widened";
          const altSettings = { ...settings, lineBroadening: altLb };
          const altFit = await fitWithMethod(engine, {
            lcm: f.lcm,
            label: `${datasetLabel(input, k)} [lb-${altLb}]`,
            title: `LCModel line broadening ${altLb}`,
            choice,
            range,
            settings: altSettings,
            bases,
            generated,
          });
          const altMap = new Map(altFit.fit.rows.map((r) => [r.name, exactOf(r)]));
          const deltas = {};
          for (const r of f.rows) {
            const baseC = exactOf(r);
            const altC = altMap.get(r.name);
            if (baseC > 0 && r.sdPercent <= 25 && Number.isFinite(altC)) {
              deltas[r.name] = Number((((altC - baseC) / baseC) * 100).toFixed(2));
            }
          }
          if (Object.keys(deltas).length) {
            methodSensitivities.push({
              id: "lcmodelLineBroadening",
              label: `LCModel line-broadening prior (${altLb} vs ${curLb})`,
              deltasPercent: deltas,
            });
          }
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        log(`Method sensitivity check skipped: ${err.message}`, "warning");
      }
    }
  }

  const budgetState = {
    tier,
    jackknife,
    methodSensitivities,
    preprocessingAvailable,
    preprocessingReason,
  };
  return recomputeFitErrorBudget(entry, {
    budgetState,
    placement,
    manualFractionSd,
  });
}

/**
 * Synchronously refresh the analytic tissue/relaxation/placement terms of an
 * already-computed error budget whenever tissue fractions or T1 change, reusing
 * any previously computed Full-tier jackknife and method sensitivities.
 */
export function recomputeFitErrorBudget(entry, {
  budgetState = entry?.fit?.errorBudget?._state ?? null,
  placement = null,
  manualFractionSd = null,
} = {}) {
  const f = entry?.fit;
  if (!f || !budgetState || budgetState.tier === "off") return null;
  const budget = computeErrorBudget({
    rows: f.rows,
    unit: f.unit,
    ratioTo: f.ratioTo,
    waterScaled: Boolean(f.water),
    fitMethod: f.method ?? "lcmodel",
    ecc: Boolean(f.eccApplied),
    metabRaw: f.lcm?.raw ?? null,
    waterRaw: f.water ? (f.lcm?.h2o ?? null) : null,
    deltat: f.lcm?.deltat ?? null,
    correction: f.correction ?? null,
    placement,
    manualFractionSd,
    jackknife: budgetState.jackknife,
    methodSensitivities: budgetState.methodSensitivities,
    tier: budgetState.tier,
    preprocessingAvailable: budgetState.preprocessingAvailable,
    preprocessingReason: budgetState.preprocessingReason,
  });
  if (budget) Object.defineProperty(budget, "_state", { value: budgetState, enumerable: false });
  return budget;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** The report of one fit, as a complete HTML document. */
export function reportHtml(entry, input, versions) {
  const f = entry.fit;
  const ds = input.kind === "fida" ? input.datasets[entry.index] : null;
  const displayName = ds
    ? (entry.windowLabel ? `${ds.label} — ${entry.windowLabel}` : ds.label)
    : input.name;
  const dataset = ds
    ? { name: displayName, file: ds.path ?? ds.name, waterFile: ds.water ? (ds.waterPath ?? ds.water) : null, format: ds.format, header: ds.header, edited: Boolean(f.lcm.edited) }
    : { name: input.name, file: input.name, waterFile: input.waterName, format: "LCModel .RAW", header: { hzpppm: f.lcm.hzpppm, teMs: input.header.teMs, sequence: input.header.sequence, points: input.points }, edited: Boolean(f.lcm.edited) };
  const p = entry.processed;
  return buildReport({
    generated: `${entry.generated.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    versions,
    dataset,
    basis: entry.basis,
    control: f.control,
    preprocessing: p?.report ?? null,
    spectra: p ? { processed: p.spectrum, unprocessed: p.unprocessed, editOff: p.editOff } : null,
    fit: f,
  });
}

/**
 * A fit's downloads, keyed by role (the automation artifact roles), in the
 * order the app lists them. Each has `body`, or `make()` when it is built on
 * demand. The tissue correction's files come from tissue.js tissueTexts.
 */
export function resultTexts(entry, input, versions) {
  const { fit: f } = entry;
  const baseLabel = datasetLabel(input, entry.index);
  const stem = fileStem(entry.windowId ? `${baseLabel}_${entry.windowId}` : baseLabel);
  const text = (name, body, type = "text/plain") => ({ name, body, type });
  const entries = {
    concentrations: { description: "Concentrations (.csv)", ...text(`${stem}_concentrations.csv`, concentrationsCsv(f.rows, f.ratioTo), "text/csv"), viewable: false },
    fitReport: { description: "Report, printable (.html)", name: `${stem}_report.html`, type: "text/html", make: () => reportHtml(entry, input, versions) },
  };
  if (f.method === "quest") {
    entries.fitCurves = { description: "QUEST fit curves (.csv)", ...text(`${stem}_quest_curves.csv`, fitCurvesCsv(f.coord), "text/csv") };
    entries.fitParameters = { description: "QUEST fit parameters (.json)", ...text(`${stem}_quest_parameters.json`, JSON.stringify(f.questParameters ?? {}, null, 2), "application/json"), viewable: false };
    entries.raw = { description: "Preprocessed spectrum (.RAW)", ...text(`${stem}.RAW`, f.lcm.raw), viewable: false };
  } else {
    entries.table = { description: "LCModel table (.table)", ...text(`${stem}.table`, f.table), viewable: false };
    entries.coord = { description: "LCModel fit curves (.coord)", ...text(`${stem}.coord`, f.outputs[FILES.coord] ?? "") };
    entries.raw = { description: f.lcm.edited ? "Difference spectrum for LCModel (.RAW)" : "Spectrum for LCModel (.RAW)", ...text(`${stem}.RAW`, f.lcm.raw), viewable: false };
    entries.control = { description: "LCModel control file", ...text(`${stem}.control`, f.control), viewable: false };
  }
  if (f.lcm.editOff) entries.editOff = { description: "Edit-OFF spectrum for LCModel (.RAW)", ...text(`${stem}_edit_off.RAW`, f.lcm.editOff), viewable: false };
  if (f.water) entries.h2o = { description: f.method === "quest" ? "Water reference (.H2O)" : "Water reference for LCModel (.H2O)", ...text(`${stem}.H2O`, f.lcm.h2o), viewable: false };
  if (f.lcm.mrSpectrosRaw) {
    entries.mrSpectrosRaw = { description: "ProFit-1D / MR_spectroS spectrum (.RAW)", ...text(`${stem}_mrspectros.RAW`, f.lcm.mrSpectrosRaw), viewable: false };
  }
  if (f.lcm.mrSpectrosWaterRaw) {
    entries.mrSpectrosWaterRaw = { description: "ProFit-1D / MR_spectroS water (.RAW)", ...text(`${stem}_mrspectros_water.RAW`, f.lcm.mrSpectrosWaterRaw), viewable: false };
  }
  if (f.baselineSweep) {
    entries.baselineSweep = { description: "mAIC baseline sweep (.json)", ...text(`${stem}_baseline_maic.json`, JSON.stringify(f.baselineSweep, null, 2), "application/json"), viewable: false };
  }
  if (entry.processed) entries.preprocessing = { description: "FID-A report (.json)", ...text(`${stem}_fida.json`, JSON.stringify(entry.processed.report, null, 2), "application/json") };
  if (f.errorBudget) {
    entries.errorBudgetCsv = { description: "Error propagation budget (.csv)", ...text(`${stem}_error_budget.csv`, errorBudgetCsv(f.errorBudget), "text/csv"), viewable: false };
    entries.errorBudgetJson = { description: "Error propagation budget (.json)", ...text(`${stem}_error_budget.json`, JSON.stringify(f.errorBudget, null, 2), "application/json"), viewable: false };
  }
  return entries;
}

/** Group table records, in dataset order, with unreadable files as failed rows. */
export function groupRecords(input, fits) {
  const indices = [...fits.keys()].sort((a, b) => a - b);
  const records = indices.map((k) => {
    const entry = fits.get(k);
    const ds = input.datasets[k];
    const f = entry.fit;
    return groupRecord({
      name: ds.label,
      file: ds.path ?? ds.name,
      format: ds.format,
      status: entry.status,
      error: entry.error,
      basis: entry.basis?.id,
      edited: f ? f.lcm.edited : isEdited(input, k),
      unit: f?.unit,
      ratioTo: f?.ratioTo,
      preprocessing: entry.processed?.report,
      summary: f?.coord.summary,
      metabolites: f?.rows,
      macromoleculeModel: f?.macromoleculeModel,
      lineBroadening: f?.lineBroadening,
      correction: f?.correction,
    });
  });
  for (const e of input.loadErrors ?? []) {
    indices.push(-1);
    records.push(groupRecord({ name: e.file, status: STATUS.failed, error: e.error }));
  }
  return { indices, records };
}

/** The measurements and provenance a single fit reports (the fit operation's). */
export function fitSummary(entry, basisName) {
  const f = entry.fit;
  const corrected = f.correction;
  return {
    measurements: {
      unit: f.unit,
      ratioTo: f.ratioTo ?? null,
      metabolites: Object.fromEntries(f.rows.map((r) => [r.name, { concentration: r.concentration, sdPercent: r.sdPercent, ratio: r.ratio ?? null, ...(r.note ? { note: r.note } : {}) }])),
      ...f.coord.summary,
      tissue: corrected
        ? {
          unit: corrected.constants.unit,
          method: corrected.constants.method,
          fractions: corrected.fractions,
          source: corrected.source,
          metaboliteRelaxation: corrected.constants.metaboliteRelaxation,
          metabolites: Object.fromEntries(corrected.rows.map((r) => [r.name, { corrected: r.corrected, alphaCorrected: r.alphaCorrected ?? null }])),
        }
        : null,
      ...(f.baselineSweep ? { baselineSweep: f.baselineSweep } : {}),
      ...(f.errorBudget ? { errorBudget: f.errorBudget } : {}),
    },
    provenance: {
      fitMethod: f.method ?? "lcmodel",
      basisSet: basisName,
      pipeline: entry.processed?.report.pipeline ?? "LCModel .RAW, no preprocessing",
      sptype: f.lcm.edited ? "mega-press-3" : null,
      macromoleculeModel: f.macromoleculeModel,
      lineBroadening: f.lineBroadening,
      control: f.control,
      ...(f.method === "quest" ? { quest: f.questParameters } : {}),
    },
  };
}

/** Each dataset of a group run, as the fit-group operation reports it. */
export function groupMeasurements(records) {
  return records.map((r) => ({
    name: r.name,
    file: r.file,
    status: r.status,
    error: r.error,
    basisSet: r.basis,
    edited: r.edited,
    unit: r.unit,
    ratioTo: r.ratioTo,
    fwhmPpm: r.fwhmPpm,
    snr: r.lcmSnr,
    shiftPpm: r.shiftPpm,
    fidaSnr: r.fidaSnr,
    fidaLinewidthHz: r.fidaLinewidthHz,
    averagesRemoved: r.averagesRemoved,
    macromoleculeModel: r.macromoleculeModel,
    lineBroadening: r.lineBroadening,
    tissueFractions: r.fractionSource ? { gm: r.fractionGM, wm: r.fractionWM, csf: r.fractionCSF, source: r.fractionSource } : null,
    metabolites: Object.fromEntries(r.metabolites.map((m) => [m.name, { concentration: m.concentration, sdPercent: m.sdPercent, ratio: m.ratio, tissueCorrected: m.tissueCorrected, alphaCorrected: m.alphaCorrected }])),
  }));
}

// ---------------------------------------------------------------------------
// Functional MRS (fMRS) workflow
// ---------------------------------------------------------------------------

async function fitPreparedSpectrum(engine, { lcm, label, choice, range, settings, bases, generated, log }) {
  return fitWithMethod(engine, { lcm, label, title: label, choice, range, settings, bases, generated, log });
}

/**
 * Run functional MRS preprocessing (transient-preserving coil combine, bad-
 * average removal, drift correction, global phasing/referencing, binning,
 * optional BOLD linewidth matching), fit each bin (and grand mean when 2D
 * dynamic GLM is enabled) with LCModel, classify QC, and fit temporal GLMs.
 */
export async function fitFmrsDataset(engine, {
  input,
  index: k = 0,
  choice,
  range,
  settings,
  bases,
  fmrs,
  generated = new Date(),
  signal,
  onStep = () => {},
  onPreprocessed = null,
  onBinProgress = () => {},
  log = () => {},
}) {
  if (input.kind !== "fida") {
    throw new Error("Functional MRS requires multi-transient raw spectroscopy data (not an averaged .RAW file).");
  }
  const ds = input.datasets[k];
  if (!ds) {
    throw new Error(`Dataset index ${k} is out of range.`);
  }
  if (isEdited(input, k) || (ds.header?.subspectra ?? 1) > 1) {
    throw new Error("Functional MRS binning currently supports unedited spectra only (not MEGA-PRESS or edited subspectra).");
  }
  const header = ds.header ?? {};
  const keptAverages = header.averages ?? 1;
  if (keptAverages < 2) {
    throw new Error(`${ds.label} has only ${keptAverages} average; functional MRS requires unaveraged multi-transient data.`);
  }
  const rawAverages = header.rawTransientCount ?? keptAverages;
  if (!Number.isFinite(header.trMs) || !(header.trMs > 0)) {
    throw new Error(`${ds.label} records no valid repetition time (TR); functional MRS requires a positive TR.`);
  }
  const trS = header.trMs / 1000;
  const totalDurationS = rawAverages * trS;
  if (fmrs.events?.length) {
    log(`${ds.label}: aligning ${fmrs.events.length} stimulus events on a fixed-TR timeline (TR = ${trS.toFixed(3)} s, ${rawAverages} transients = ${totalDurationS.toFixed(1)} s; assumes no mid-scan pauses).`);
    const outOfRange = fmrs.events.filter((e) =>
      e.onset >= totalDurationS || (e.duration > 0 ? e.onset + e.duration <= 0 : e.onset < 0),
    );
    if (outOfRange.length) {
      log(`${ds.label}: ${outOfRange.length} stimulus event(s) fall outside the fixed-TR scan window [0, ${totalDurationS.toFixed(1)} s].`, "warning");
    }
  }
  checkBasis(headerFor(input, k, null), choice, bases);
  const binSpecs = buildFmrsBins({
    mode: fmrs.mode ?? "sliding",
    averages: rawAverages,
    trS,
    windowSize: fmrs.windowSize ?? 4,
    stepSize: fmrs.stepSize ?? fmrs.windowSize ?? 4,
    events: fmrs.events ?? [],
    baselineLabel: fmrs.baselineLabel ?? "Rest",
  });
  const [defStart, defEnd] = defaultRangeText(input, k, choice, settings.mmModel, bases).map(Number);
  const fitRange = [range?.[0] ?? defStart, range?.[1] ?? defEnd];

  // Match Stage 1 LCModel's effective ECC setting: LCModel only runs DOECC when
  // water scaling is enabled and a water reference is attached.
  const effectiveEcc = Boolean(settings.scaleWater && settings.ecc && ds.water);
  signal?.throwIfAborted();
  onStep(`Preprocessing ${rawAverages} transients into ${binSpecs.length} fMRS bins…`);
  const pre = await engine.processFmrs(k, {
    ...preprocessingOptions(input, k, settings.preprocessing),
    eddyCurrentCorrection: effectiveEcc,
    bins: binSpecs,
    matchLinewidth: Boolean(fmrs.matchLinewidth),
    targetLinewidthHz: fmrs.targetLinewidthHz > 0 ? fmrs.targetLinewidthHz : undefined,
    exportTransients: Boolean(fmrs.dynamicGlm),
    dynamicPpmStart: fitRange[0],
    dynamicPpmEnd: fitRange[1],
  });
  signal?.throwIfAborted();
  for (const w of pre.report?.warnings ?? []) log(`${ds.label}: ${w}`, "warning");
  log(
    `FID-A fMRS, ${ds.label}: ${pre.report.averagesKept}/${pre.report.averagesRaw} transients kept, ${pre.bins.length} bins`
      + (pre.report.matchLinewidth && pre.report.targetLinewidthHz ? `, BOLD target LW ${pre.report.targetLinewidthHz.toFixed(1)} Hz` : ""),
  );
  onPreprocessed?.(pre);

  const attachWater = (lcm) => (lcm ? { ...lcm, h2o: lcm.h2o ?? pre.waterH2o ?? null } : null);
  const isFatalError = (error) =>
    error?.name === "AbortError" || Boolean(error?.trap) || error instanceof WebAssembly.RuntimeError;

  const basisInfo = (await basisFor(choice, bases)).info;
  signal?.throwIfAborted();
  let grandEntry = null;
  const totalSteps = pre.bins.length + (fmrs.dynamicGlm ? 1 : 0);
  let stepDone = 0;

  if (fmrs.dynamicGlm && pre.grandMean?.lcmodel) {
    signal?.throwIfAborted();
    onBinProgress(stepDone / totalSteps, "Fitting grand mean for dynamic spectral projection…");
    try {
      const fitted = await fitPreparedSpectrum(engine, {
        lcm: attachWater(pre.grandMean.lcmodel),
        label: `${ds.label} (grand mean)`,
        choice,
        range: fitRange,
        settings,
        bases,
        generated,
        log,
      });
      signal?.throwIfAborted();
      grandEntry = {
        index: k,
        windowId: "grand_mean",
        windowLabel: "grand mean",
        status: STATUS.fitted,
        generated,
        basis: fitted.basis,
        processed: { report: pre.report, spectrum: pre.grandMean.spectrum, unprocessed: pre.grandMean.unprocessed },
        fit: fitted.fit,
      };
    } catch (error) {
      if (isFatalError(error)) throw error;
      log(`${ds.label} (grand mean): ${error.message}`, "warning");
    }
    stepDone += 1;
  }

  const windows = [];
  for (let i = 0; i < pre.bins.length; i += 1) {
    signal?.throwIfAborted();
    const b = pre.bins[i];
    onBinProgress(stepDone / totalSteps, `Fitting ${b.label} (${i + 1} of ${pre.bins.length})…`);
    stepDone += 1;
    if (!b.lcmodel) {
      windows.push({
        ...b,
        index: i,
        status: STATUS.failed,
        error: b.emptyReason ?? "No kept transients in this bin.",
        basis: basisInfo.id,
        entry: null,
        metabolites: [],
      });
      continue;
    }
    try {
      const fitted = await fitPreparedSpectrum(engine, {
        lcm: attachWater(b.lcmodel),
        label: `${ds.label} — ${b.label}`,
        choice,
        range: fitRange,
        settings,
        bases,
        generated,
        log,
      });
      signal?.throwIfAborted();
      const s = fitted.fit.coord.summary;
      const entry = {
        index: k,
        windowIndex: i,
        windowId: b.id,
        windowLabel: b.label,
        status: STATUS.fitted,
        generated,
        basis: fitted.basis,
        processed: { report: pre.report, spectrum: b.spectrum, unprocessed: pre.grandMean?.unprocessed ?? null },
        fit: fitted.fit,
      };
      windows.push({
        ...b,
        index: i,
        status: STATUS.fitted,
        error: null,
        basis: fitted.basis.id,
        unit: fitted.fit.unit,
        ratioTo: fitted.fit.ratioTo,
        fwhmPpm: s.fwhmPpm,
        lcmSnr: s.snr,
        shiftPpm: s.shiftPpm,
        phase0Deg: s.phase0Deg,
        phase1DegPerPpm: s.phase1DegPerPpm,
        metabolites: fitted.fit.rows.map((r) => ({
          name: r.name,
          concentration: r.concentration,
          sdPercent: r.sdPercent,
          ratio: r.ratio ?? null,
        })),
        entry,
      });
    } catch (error) {
      if (isFatalError(error)) throw error;
      log(`${b.label}: ${error.message}`, "error");
      windows.push({
        ...b,
        index: i,
        status: STATUS.failed,
        error: error.message,
        basis: basisInfo.id,
        entry: null,
        metabolites: [],
      });
    }
  }

  signal?.throwIfAborted();
  const fittedCount = windows.filter((w) => w.status === STATUS.fitted).length;
  const qc = classifyWindowQc(windows, {
    hzpppm: pre.header?.hzpppm ?? header.hzpppm,
    baselineCondition: fmrs.baselineCondition ?? null,
  });
  const windowedStats = analyzeFmrsWindows(qc.windows, {
    baselineCondition: qc.baselineCondition,
    valueKey: "concentration",
  });
  const dynamicGlm = fmrs.dynamicGlm && grandEntry?.fit?.coord && pre.dynamic
    ? fitDynamicSpectralGlm({
        dynamic: pre.dynamic,
        grandCoord: grandEntry.fit.coord,
        events: fmrs.events ?? [],
        trS: pre.report.trS ?? trS,
        baselineCondition: qc.baselineCondition,
        method: grandEntry.fit.method ?? "lcmodel",
      })
    : null;
  if (dynamicGlm?.aligned === false) {
    log(`${ds.label}: ${dynamicGlm.error}`, "warning");
  }

  const grandProcessed = pre.grandMean
    ? { report: pre.report, spectrum: pre.grandMean.spectrum, unprocessed: pre.grandMean.unprocessed ?? null }
    : null;

  return {
    datasetIndex: k,
    datasetName: ds.label,
    generated,
    basis: basisInfo,
    header: pre.header ?? header,
    report: pre.report,
    transients: pre.report.transients ?? [],
    events: fmrs.events ?? [],
    mode: fmrs.mode ?? "sliding",
    timingModel: "fixed-tr",
    trS: pre.report.trS ?? trS,
    matchLinewidth: Boolean(fmrs.matchLinewidth),
    targetLinewidthHz: pre.report.targetLinewidthHz ?? null,
    fittedCount,
    grandProcessed,
    grandEntry,
    windows: qc.windows,
    conditionSummary: qc.conditionSummary,
    baselineCondition: qc.baselineCondition,
    windowedStats,
    dynamicGlm,
  };
}

/** Downloadable files for a completed fMRS run. */
export function fmrsResultTexts(fmrsResult, versions) {
  const stem = fileStem(fmrsResult.datasetName);
  const generated = `${fmrsResult.generated.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return {
    fmrsReport: {
      description: "fMRS QC & time-course report (.html)",
      name: `${stem}_fmrs_report.html`,
      type: "text/html",
      make: () => buildFmrsReport({
        datasetName: fmrsResult.datasetName,
        generated,
        versions,
        basis: fmrsResult.basis,
        mode: fmrsResult.mode,
        trS: fmrsResult.trS ?? fmrsResult.report?.trS ?? null,
        matchLinewidth: fmrsResult.matchLinewidth,
        targetLinewidthHz: fmrsResult.targetLinewidthHz,
        events: fmrsResult.events,
        transients: fmrsResult.transients,
        windows: fmrsResult.windows,
        conditionSummary: fmrsResult.conditionSummary,
        baselineCondition: fmrsResult.baselineCondition,
        windowedStats: fmrsResult.windowedStats,
        dynamicGlm: fmrsResult.dynamicGlm,
      }),
    },
    fmrsTimeCourse: {
      description: "fMRS time course, long (.csv)",
      name: `${stem}_fmrs_timecourse.csv`,
      type: "text/csv",
      body: fmrsTimeCourseCsvLong(fmrsResult.windows),
      viewable: false,
    },
    fmrsTimeCourseWide: {
      description: "fMRS time course, wide (.csv)",
      name: `${stem}_fmrs_timecourse_wide.csv`,
      type: "text/csv",
      body: fmrsTimeCourseCsvWide(fmrsResult.windows),
      viewable: false,
    },
    fmrsTransients: {
      description: "fMRS transient drift & QC (.csv)",
      name: `${stem}_fmrs_transients.csv`,
      type: "text/csv",
      body: fmrsTransientsCsv(fmrsResult.transients, fmrsResult.events, fmrsResult.report?.trS ?? 1),
      viewable: false,
    },
    fmrsStats: {
      description: "fMRS condition contrasts & GLM (.csv)",
      name: `${stem}_fmrs_stats.csv`,
      type: "text/csv",
      body: fmrsStatsCsv({ windowedStats: fmrsResult.windowedStats, dynamicGlm: fmrsResult.dynamicGlm }),
      viewable: false,
    },
  };
}
