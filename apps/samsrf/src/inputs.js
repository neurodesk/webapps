// The input slots of a SamSrf session and how a dropped file finds its slot.
// Pure: no DOM, so the rules are unit-tested under Node.
import { compareRunNames, hemisphereOf, isNiftiFile, isSubjectHrf, isSubjectHrfFile, resolveHemisphere } from "@neurodesk/samsrf/inputs";
import { sameNiftiGrid } from "@neurodesk/samsrf/nifti";
import { isOutputMapName, resultPrefixOf } from "./results.js";

/** @typedef {'white' | 'pial' | 'inflated' | 'sphere' | 'mesh' | 'curv' | 'area'} SurfaceRole */
/** @typedef {'runs' | 'apertures' | 'roi' | 'surfaces' | 'template' | 'seed' | 'subjectHrf' | 'model' | 'results'} Slot */

/**
 * @typedef {{
 *   runs: File[],
 *   apertures: File | null,
 *   roi: File | null,
 *   surfaces: Partial<Record<SurfaceRole, File>>,
 *   template: File | null,
 *   seed: File | null,
 *   subjectHrf: File | null,
 * }} Inputs
 */

/** @returns {Inputs} */
export function emptyInputs() {
  return { runs: [], apertures: null, roi: null, surfaces: {}, template: null, seed: null, subjectHrf: null };
}

const FREESURFER_SURFACE = /(?:^|[._-])(white|pial|inflated|sphere|orig|smoothwm|midthickness)(?:\.surf)?(?:\.gii)?$/i;
const MESH_GII = /\.surf\.gii$|(?:^|[._-])(white|pial|inflated|sphere|midthickness)(?:\.surf)?\.gii$/i;
const APERTURE_HINT = /(?:^|[._-])(aps?|apertures?|stim|bars?|wedges?|rings?)(?:[._-]|$)/i;
const MASK_HINT = /(?:^|[._-])(mask|roi|label|v1|v2|v3|v123|occ|cortex|brainmask|gm|grey|gray)(?:[._-]|$)/i;

/** Whether the active inputs are volumetric NIfTI or cortical surface GIfTI. */
export function inputSpace(inputs) {
  if (inputs.runs?.some((file) => isNiftiFile(file.name))) return "volume";
  if (!inputs.runs?.length && inputs.roi && isNiftiFile(inputs.roi.name)) return "volume";
  return "surface";
}

/**
 * Where a file belongs, judged by its name and optional sniffed NIfTI header info
 * (`{ kind: 'run' | 'volume3d', header, matchesRunGrid }`).
 * @returns {{ slot: Slot, role?: SurfaceRole } | null}
 */
export function classifyFile(name, niftiMeta = null) {
  const base = name.split("/").pop();
  if (/\.label$/i.test(base)) return { slot: /seed/i.test(base) ? "seed" : "roi" };
  if (isSubjectHrfFile(base)) return { slot: "subjectHrf" };
  if (/\.zip$/i.test(base) || /_lossless\.bin$/i.test(base) || /_provenance\.json$/i.test(base)) return { slot: "results" };
  if (isNiftiFile(base)) {
    // A sniffed 4D time-series header outranks output-suffix filenames (output maps are always 3D).
    if (niftiMeta?.kind === "run") return { slot: "runs" };
    if (isOutputMapName(base)) return { slot: "results" };
    if (niftiMeta?.kind === "volume3d") {
      if (APERTURE_HINT.test(base) && !MASK_HINT.test(base)) return { slot: "apertures" };
      if (MASK_HINT.test(base) && !APERTURE_HINT.test(base)) return { slot: "roi" };
      if (niftiMeta.matchesRunGrid) return { slot: "roi" };
      return { slot: "apertures" };
    }
    if (MASK_HINT.test(base) && !APERTURE_HINT.test(base)) return { slot: "roi" };
    return { slot: "apertures" };
  }
  if (/\.(mat|gif)$/i.test(base)) return { slot: "apertures" };
  if (/\.json$/i.test(base)) return { slot: "model" };
  if (/\.(curv|sulc)$/i.test(base)) return { slot: "surfaces", role: "curv" };
  if (/\.area$/i.test(base)) return { slot: "surfaces", role: "area" };
  if (/\.gii$/i.test(base)) {
    if (isOutputMapName(base)) return { slot: "results" };
    if (MESH_GII.test(base)) return { slot: "surfaces", role: surfaceRole(base) ?? "mesh" };
    if (/benson|template|atlas/i.test(base)) return { slot: "template" };
    return { slot: "runs" };
  }
  const surface = surfaceRole(base);
  if (surface) return { slot: "surfaces", role: surface };
  return null;
}

function surfaceRole(base) {
  const match = FREESURFER_SURFACE.exec(base);
  if (!match) return null;
  const kind = match[1].toLowerCase();
  return ["white", "pial", "inflated", "sphere"].includes(kind) ? kind : "mesh";
}

/** How the status bar names each slot that takes one file. */
const SLOT_LABELS = { apertures: "apertures file", roi: "ROI mask or label", template: "template map", seed: "seed label", subjectHrf: "subject HRF fit", model: "model JSON" };

/**
 * Sort files into slots. Returns the slots they fill and the names nothing took.
 * Runs use lexical name order (1, 10, 2), matching MATLAB dir.
 * Pass optional `{ niftiInfo, runGrid, resultFileNames }` when NIfTI headers or provenance
 * sidecars have been inspected so 4D runs, 3D ROI masks, 3D aperture movies, and custom
 * result maps are routed accurately.
 */
export function sortFiles(files, { niftiInfo = null, runGrid = null, resultFileNames = null } = {}) {
  /** @type {Partial<Inputs> & { model?: File, results?: File[] }} */
  const filled = {};
  const ignored = [];
  // Detect a 4D NIfTI run grid in this drop (if any) so grid-matched 3D NIfTIs route to ROI.
  let effectiveRunGrid = runGrid;
  if (niftiInfo) {
    for (const file of files) {
      if (resultFileNames?.has(file.name)) continue;
      const info = niftiInfo.get(file);
      if (info?.kind === "run" && info.header) {
        effectiveRunGrid = info.header;
        break;
      }
    }
  }
  const metaFor = (file) => {
    const info = niftiInfo?.get(file);
    if (!info) return null;
    if (info.kind === "volume3d" && effectiveRunGrid && info.header) {
      return { ...info, matchesRunGrid: sameNiftiGrid(info.header, effectiveRunGrid) };
    }
    return info;
  };

  // Detect result prefixes first so a sidecar `*_model.json` dropped alongside results goes to
  // `filled.results` rather than colliding with a separate input model JSON.
  const resultPrefixes = new Set();
  for (const file of files) {
    const target = resultFileNames?.has(file.name)
      ? { slot: "results" }
      : classifyFile(file.webkitRelativePath || file.name, metaFor(file));
    if (target?.slot === "results") {
      const prefix = resultPrefixOf(file.name);
      if (prefix) resultPrefixes.add(prefix.replaceAll(" ", "_"));
    }
  }
  for (const file of files) {
    const target = resultFileNames?.has(file.name)
      ? { slot: "results" }
      : classifyFile(file.webkitRelativePath || file.name, metaFor(file));
    if (!target) {
      ignored.push(file.name);
    } else if (target.slot === "model" && resultPrefixes.size && file.name.endsWith("_model.json") && resultPrefixes.has(resultPrefixOf(file.name)?.replaceAll(" ", "_"))) {
      (filled.results ??= []).push(file);
    } else if (target.slot === "runs") {
      (filled.runs ??= []).push(file);
    } else if (target.slot === "results") {
      (filled.results ??= []).push(file);
    } else if (target.slot === "surfaces") {
      const previous = filled.surfaces?.[target.role];
      if (previous) throw new Error(`Choose one ${target.role} file: ${previous.name} and ${file.name} are ambiguous.`);
      (filled.surfaces ??= {})[target.role] = file;
    } else {
      const previous = filled[target.slot];
      if (previous) throw new Error(`Choose one ${SLOT_LABELS[target.slot]}: ${previous.name} and ${file.name} are ambiguous.`);
      filled[target.slot] = file;
    }
  }
  filled.runs?.sort(compareRunNames);
  if (filled.runs?.length) {
    const niftiRuns = filled.runs.filter((file) => isNiftiFile(file.name)).length;
    if (niftiRuns > 0 && niftiRuns < filled.runs.length) {
      throw new Error("Cannot mix volumetric NIfTI runs with surface GIfTI runs.");
    }
  }
  validateHemisphere(filled);
  return { filled, ignored };
}

/** Put sorted files into a session: filled slots are replaced, the rest kept. */
export function mergeInputs(inputs, filled) {
  return {
    ...inputs,
    ...Object.fromEntries(Object.entries(filled).filter(([slot]) => slot !== "model" && slot !== "surfaces" && slot !== "results")),
    surfaces: { ...inputs.surfaces, ...filled.surfaces },
  };
}

function validateHemisphere(inputs) {
  const surfaceRuns = (inputs.runs ?? []).filter((file) => !isNiftiFile(file.name));
  const surfaceRoi = inputs.roi && !isNiftiFile(inputs.roi.name) ? inputs.roi.name : null;
  return resolveHemisphere([
    ...surfaceRuns.map(file => file.name),
    surfaceRoi,
    inputs.seed?.name,
    inputs.template?.name,
    ...Object.values(inputs.surfaces ?? {}).map(file => file.name),
  ]);
}

/** File names consumed by the active analysis (excluding display-only surfaces and inactive CF slots). */
export function scientificInputNames(analysis, model, inputs) {
  const names = [...(inputs.runs ?? []).map((file) => file.name), inputs.roi?.name];
  if (analysis === "cf") {
    names.push(inputs.seed?.name, inputs.template?.name, inputs.surfaces?.area?.name);
    if (Number(model?.Smoothing) > 0) names.push(inputs.surfaces?.white?.name);
  }
  return names.filter(Boolean);
}

/** Resolved hemisphere of the active scientific inputs, or null if conflicting. */
export function scientificHemisphere(analysis, model, inputs) {
  if (inputSpace(inputs) === "volume") return "vol";
  try {
    return resolveHemisphere(scientificInputNames(analysis, model, inputs));
  } catch {
    return null;
  }
}

/** Non-null message when a display mesh names a known hemisphere opposite to the analysis. */
export function previewHemisphereConflict(analysisHemisphere, surfaceFile) {
  if (!surfaceFile || !analysisHemisphere || analysisHemisphere === "srf" || analysisHemisphere === "vol") return null;
  const meshSide = hemisphereOf(surfaceFile.name);
  if (meshSide === "srf" || meshSide === analysisHemisphere) return null;
  return `Preview skipped: ${surfaceFile.name} is ${meshSide}, while the analysis is ${analysisHemisphere}.`;
}

/** What a mesh is drawn on: the inflated surface when there is one. */
export function displaySurface(surfaces) {
  return surfaces.inflated ?? surfaces.mesh ?? surfaces.white ?? surfaces.pial ?? surfaces.sphere ?? null;
}

/**
 * The inputs an analysis still lacks, as the words shown on the Run button's hint.
 * @param {import('./models.js').Analysis} analysis
 */
export function missingInputs(analysis, model, inputs) {
  const missing = [];
  const space = inputSpace(inputs);
  const niftiRunCount = inputs.runs.filter((file) => isNiftiFile(file.name)).length;
  if (!inputs.runs.length) missing.push("runs");
  else if (niftiRunCount > 0 && niftiRunCount < inputs.runs.length) {
    missing.push("runs of one format (all GIfTI or all NIfTI)");
  }
  if (space === "volume") {
    if (analysis === "cf") missing.push("surface GIfTI runs (connective fields require cortical surface data)");
    if (inputs.roi && !isNiftiFile(inputs.roi.name)) missing.push("a 3D NIfTI ROI mask (replace the .label ROI)");
  } else if (inputs.roi && isNiftiFile(inputs.roi.name)) {
    missing.push("a FreeSurfer .label ROI (replace the NIfTI ROI mask)");
  }
  if (analysis === "cf") {
    if (space !== "volume") {
      if (!inputs.template) missing.push("a template map");
      if (!inputs.seed) missing.push("a seed label");
      if (!inputs.surfaces.area) missing.push("a surface area file");
      if (Number(model.Smoothing) > 0 && !inputs.surfaces.white) missing.push("a white surface");
    }
  } else {
    if (!inputs.apertures) missing.push("apertures");
    if (isSubjectHrf(model.Hrf) && !inputs.subjectHrf) missing.push(`the subject HRF ${model.Hrf}.mat`);
  }
  if (space !== "volume" && scientificHemisphere(analysis, model, inputs) === null) {
    missing.push("matching hemispheres (replace conflicting files or clear inputs)");
  }
  return missing;
}

/** Whether two sessions carry the same scientific inputs for the active analysis and model. */
export function sameScientificInputs(a, b, analysis, model) {
  if (a.runs.length !== b.runs.length || a.runs.some((file, index) => file !== b.runs[index])) return false;
  if (a.roi !== b.roi) return false;
  if (analysis === "cf") {
    if (a.template !== b.template || a.seed !== b.seed || a.surfaces.area !== b.surfaces.area) return false;
    if (Number(model.Smoothing) > 0 && a.surfaces.white !== b.surfaces.white) return false;
    return true;
  }
  return a.apertures === b.apertures && a.subjectHrf === b.subjectHrf;
}
