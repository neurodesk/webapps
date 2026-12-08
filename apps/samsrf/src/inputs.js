// The input slots of a SamSrf session and how a dropped file finds its slot.
// Pure: no DOM, so the rules are unit-tested under Node.
import { compareRunNames, hemisphereOf, isNiftiFile, isSubjectHrf, isSubjectHrfFile, isVertexHrf, resolveHemisphere } from "@neurodesk/samsrf/inputs";
import { hemisphereStem, pairHemisphereRuns } from "@neurodesk/samsrf/bilateral";
import { sameNiftiGrid } from "@neurodesk/samsrf/nifti";
import { isOutputMapName, resultPrefixOf } from "./results.js";
import { seedMappingProblems } from "./seeds.js";

/** @typedef {'white' | 'pial' | 'inflated' | 'sphere' | 'mesh' | 'curv' | 'area'} SurfaceRole */
/** @typedef {'runs' | 'apertures' | 'roi' | 'surfaces' | 'template' | 'seed' | 'subjectHrf' | 'model' | 'results' | 'scheme'} Slot */

/**
 * @typedef {{
 *   runs: File[],
 *   apertures: File | null,
 *   roi: File | null,
 *   surfaces: Partial<Record<SurfaceRole, File>>,
 *   partner: {
 *     runs: File[],
 *     roi: File | null,
 *     surfaces: Partial<Record<SurfaceRole, File>>,
 *   },
 *   template: File | null,
 *   seed: File | null,
 *   subjectHrf: File | null,
 * }} Inputs
 */

/** @returns {Inputs} */
export function emptyInputs() {
  return {
    runs: [],
    apertures: null,
    roi: null,
    surfaces: {},
    partner: { runs: [], roi: null, surfaces: {} },
    template: null,
    seed: null,
    subjectHrf: null,
    vertexHrf: null,
    seedSource: null,
    seedExtraMaps: new Map(),
    seedMapping: {},
  };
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
const COLOUR_CSV_HINT = /(?:cmap|colour|color|palette|scheme|lut|wheel)/i;
const COLOUR_JSON_HINT = /(?:samsrf[_-]defaults|colour[_-]defaults|color[_-]defaults|cmap|colormap|colourmap)/i;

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
  if (/\.(lut|cmap|clut)$/i.test(base)) return { slot: "scheme" };
  if (/\.(csv|txt|tsv)$/i.test(base) && COLOUR_CSV_HINT.test(base)) return { slot: "scheme" };
  if (/\.(mat|gif)$/i.test(base)) return { slot: "apertures" };
  if (/\.json$/i.test(base)) return { slot: COLOUR_JSON_HINT.test(base) ? "scheme" : "model" };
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
const SLOT_LABELS = { apertures: "apertures file", roi: "ROI mask or label", template: "template map", seed: "seed label", subjectHrf: "subject HRF fit", model: "model JSON", scheme: "colour scheme file" };
const BILATERAL_SURFACE_ROLES = new Set(["white", "pial", "inflated", "sphere", "mesh", "curv"]);

/**
 * Sort files into slots. Returns the slots they fill and the names nothing took.
 * Runs use lexical name order (1, 10, 2), matching MATLAB dir.
 * Paired LH + RH runs, ROIs, and display surfaces (excluding CF-only `area`) populate `filled`
 * (LH) and `filled.partner` (RH) as a bilateral session.
 */
export function sortFiles(files, { niftiInfo = null, runGrid = null, resultFileNames = null } = {}) {
  /** @type {Partial<Inputs> & { model?: File, results?: File[], scheme?: File }} */
  const filled = {};
  const ignored = [];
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
  const surfaceBuckets = new Map();
  const roiCandidates = [];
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
      const bucket = surfaceBuckets.get(target.role) ?? [];
      bucket.push(file);
      surfaceBuckets.set(target.role, bucket);
    } else if (target.slot === "roi") {
      roiCandidates.push(file);
    } else {
      const previous = filled[target.slot];
      if (previous) throw new Error(`Choose one ${SLOT_LABELS[target.slot]}: ${previous.name} and ${file.name} are ambiguous.`);
      filled[target.slot] = file;
    }
  }

  // Resolve surface slots: allow one lh + one rh pair for display roles (not CF-only `area`).
  for (const [role, list] of surfaceBuckets) {
    if (list.length === 1) {
      (filled.surfaces ??= {})[role] = list[0];
      continue;
    }
    if (list.length === 2 && BILATERAL_SURFACE_ROLES.has(role)) {
      const sides = list.map((f) => hemisphereOf(f.name));
      const lhIdx = sides.indexOf("lh");
      const rhIdx = sides.indexOf("rh");
      if (lhIdx >= 0 && rhIdx >= 0 && lhIdx !== rhIdx) {
        (filled.surfaces ??= {})[role] = list[lhIdx];
        ((filled.partner ??= {}).surfaces ??= {})[role] = list[rhIdx];
        continue;
      }
    }
    throw new Error(`Choose one ${role} file: ${list[0].name} and ${list[1].name} are ambiguous.`);
  }

  // Resolve ROI slot: allow one lh.X.label + one rh.X.label pair with matching ROI stem.
  if (roiCandidates.length === 1) {
    filled.roi = roiCandidates[0];
  } else if (roiCandidates.length === 2) {
    const bothLabels = roiCandidates.every((f) => /\.label$/i.test(f.name));
    const sides = roiCandidates.map((f) => hemisphereOf(f.name));
    const lhIdx = sides.indexOf("lh");
    const rhIdx = sides.indexOf("rh");
    if (bothLabels && lhIdx >= 0 && rhIdx >= 0 && lhIdx !== rhIdx) {
      if (hemisphereStem(roiCandidates[lhIdx].name) !== hemisphereStem(roiCandidates[rhIdx].name)) {
        throw new Error(`Bilateral ROI labels do not match: ${roiCandidates[lhIdx].name} and ${roiCandidates[rhIdx].name} differ beyond hemisphere.`);
      }
      filled.roi = roiCandidates[lhIdx];
      (filled.partner ??= {}).roi = roiCandidates[rhIdx];
    } else {
      throw new Error(`Choose one ${SLOT_LABELS.roi}: ${roiCandidates[0].name} and ${roiCandidates[1].name} are ambiguous.`);
    }
  } else if (roiCandidates.length > 2) {
    throw new Error(`Choose one ${SLOT_LABELS.roi}: ${roiCandidates[0].name} and ${roiCandidates[1].name} are ambiguous.`);
  }

  // Resolve runs: pair matching lh + rh GIfTI runs into bilateral session, or keep single side.
  if (filled.runs?.length) {
    filled.runs.sort(compareRunNames);
    const niftiRuns = filled.runs.filter((file) => isNiftiFile(file.name)).length;
    if (niftiRuns > 0 && niftiRuns < filled.runs.length) {
      throw new Error("Cannot mix volumetric NIfTI runs with surface GIfTI runs.");
    }
    if (niftiRuns === 0) {
      const lhRuns = filled.runs.filter((f) => hemisphereOf(f.name) === "lh");
      const rhRuns = filled.runs.filter((f) => hemisphereOf(f.name) === "rh");
      const otherRuns = filled.runs.filter((f) => hemisphereOf(f.name) !== "lh" && hemisphereOf(f.name) !== "rh");
      if (lhRuns.length && rhRuns.length) {
        if (otherRuns.length) {
          throw new Error(`Cannot mix hemisphere-tagged runs with ${otherRuns[0].name}.`);
        }
        const paired = pairHemisphereRuns(lhRuns, rhRuns);
        filled.runs = paired.lh;
        (filled.partner ??= {}).runs = paired.rh;
      }
    }
  }

  validateHemisphere(filled);
  return { filled, ignored };
}

/** Put sorted files into a session: filled slots are replaced, the rest kept. */
export function mergeInputs(inputs, filled) {
  const prevPartner = inputs.partner ?? { runs: [], roi: null, surfaces: {} };
  const nextPartnerSurfaces = { ...prevPartner.surfaces };
  if (filled.surfaces) {
    for (const role of Object.keys(filled.surfaces)) {
      if (filled.partner?.surfaces?.[role]) nextPartnerSurfaces[role] = filled.partner.surfaces[role];
      else delete nextPartnerSurfaces[role];
    }
  }
  const nextPartner = {
    runs: filled.runs !== undefined ? (filled.partner?.runs ?? []) : prevPartner.runs,
    roi: filled.roi !== undefined ? (filled.partner?.roi ?? null) : prevPartner.roi,
    surfaces: nextPartnerSurfaces,
  };
  return {
    ...inputs,
    ...Object.fromEntries(Object.entries(filled).filter(([slot]) => slot !== "model" && slot !== "surfaces" && slot !== "results" && slot !== "partner" && slot !== "scheme")),
    surfaces: { ...inputs.surfaces, ...filled.surfaces },
    partner: nextPartner,
  };
}

function validateHemisphere(filled) {
  const hasPartner = Boolean(
    filled.partner?.runs?.length
    || filled.partner?.roi
    || Object.keys(filled.partner?.surfaces ?? {}).length,
  );
  if (hasPartner) {
    // In a bilateral drop, primary files must not be purely rh when partner holds rh.
    const primaryNames = [
      ...(filled.runs ?? []).filter((f) => !isNiftiFile(f.name)).map((f) => f.name),
      filled.roi && !isNiftiFile(filled.roi.name) ? filled.roi.name : null,
      ...Object.values(filled.surfaces ?? {}).map((f) => f.name),
    ].filter(Boolean);
    for (const name of primaryNames) {
      if (hemisphereOf(name) === "rh") {
        throw new Error(`Cannot mix unpaired ${name} with bilateral hemisphere files.`);
      }
    }
    return "bi";
  }
  const surfaceRuns = (filled.runs ?? []).filter((file) => !isNiftiFile(file.name));
  const surfaceRoi = filled.roi && !isNiftiFile(filled.roi.name) ? filled.roi.name : null;
  return resolveHemisphere([
    ...surfaceRuns.map(file => file.name),
    surfaceRoi,
    filled.seed?.name,
    filled.template?.name,
    ...Object.values(filled.surfaces ?? {}).map(file => file.name),
  ]);
}

/** Whether the session's runs are paired LH + RH bilateral surface runs. */
export function hasBilateralRuns(inputs) {
  return Boolean(inputs.partner?.runs?.length > 0 && inputs.runs?.length > 0);
}

/** File names consumed by the active analysis (excluding display-only surfaces and inactive CF slots). */
export function scientificInputNames(analysis, model, inputs) {
  const names = [
    ...(inputs.runs ?? []).map((file) => file.name),
    ...(inputs.partner?.runs ?? []).map((file) => file.name),
    inputs.roi?.name,
    inputs.partner?.roi?.name,
  ];
  if (analysis === "cf") {
    names.push(inputs.seed?.name, inputs.template?.name, inputs.surfaces?.area?.name);
    if (Number(model?.Smoothing) > 0) names.push(inputs.surfaces?.white?.name);
  }
  return names.filter(Boolean);
}

/** Resolved hemisphere of the active scientific inputs, or null if conflicting. */
export function scientificHemisphere(analysis, model, inputs) {
  if (inputSpace(inputs) === "volume") return "vol";
  if (hasBilateralRuns(inputs)) {
    if (inputs.roi && !inputs.partner?.roi) {
      const side = hemisphereOf(inputs.roi.name);
      if (side === "lh" || side === "rh") return null;
    }
    return "bi";
  }
  try {
    return resolveHemisphere(scientificInputNames(analysis, model, inputs));
  } catch {
    return null;
  }
}

/** Non-null message when a display mesh names a known hemisphere incompatible with the analysis. */
export function previewHemisphereConflict(analysisHemisphere, surfaceFile, partnerSurfaceFile = null) {
  if (!surfaceFile || !analysisHemisphere || analysisHemisphere === "srf" || analysisHemisphere === "vol") return null;
  if (partnerSurfaceFile) {
    if (analysisHemisphere === "bi") return null;
    return `Preview skipped: bilateral display surfaces (${surfaceFile.name} + ${partnerSurfaceFile.name}) do not match single-hemisphere ${analysisHemisphere} maps.`;
  }
  const meshSide = hemisphereOf(surfaceFile.name);
  if (analysisHemisphere === "bi") {
    if (meshSide === "bi" || meshSide === "srf") return null;
    return `Preview skipped: ${surfaceFile.name} is ${meshSide}, while the analysis is bilateral (bi). Drop both lh and rh surfaces or a bi surface.`;
  }
  if (meshSide === "srf" || meshSide === analysisHemisphere) return null;
  return `Preview skipped: ${surfaceFile.name} is ${meshSide}, while the analysis is ${analysisHemisphere}.`;
}

/** What a mesh is drawn on: the inflated surface when there is one. */
export function displaySurface(surfaces) {
  return surfaces.inflated ?? surfaces.mesh ?? surfaces.white ?? surfaces.pial ?? surfaces.sphere ?? null;
}

/**
 * Full display surface specification (single or paired bilateral LH + RH mesh + curvature).
 * When `preferHemisphere` is `'lh'` or `'rh'` and both sides are loaded, selects the matching side.
 */
export function displaySurfaceSpec(inputs, preferHemisphere = null) {
  const surfaces = inputs?.surfaces ?? {};
  const partnerSurfaces = inputs?.partner?.surfaces ?? {};
  const roles = ["inflated", "mesh", "white", "pial", "sphere"];
  const role = roles.find((r) => surfaces[r]);
  if (!role) return { role: null, mesh: null, partnerMesh: null, curv: null, partnerCurv: null, bilateral: false };
  const mesh = surfaces[role];
  const partnerMesh = partnerSurfaces[role] ?? null;
  const curv = surfaces.curv ?? null;
  const partnerCurv = partnerMesh ? (partnerSurfaces.curv ?? null) : null;
  if (partnerMesh && preferHemisphere === "lh") {
    return { role, mesh, partnerMesh: null, curv, partnerCurv: null, bilateral: false };
  }
  if (partnerMesh && preferHemisphere === "rh") {
    return { role, mesh: partnerMesh, partnerMesh: null, curv: partnerCurv, partnerCurv: null, bilateral: false };
  }
  const bilateral = Boolean(partnerMesh || hemisphereOf(mesh.name) === "bi");
  return { role, mesh, partnerMesh, curv, partnerCurv, bilateral };
}

/**
 * The inputs an analysis still lacks, as the words shown on the Run button's hint.
 * @param {import('./models.js').Analysis} analysis
 */
export function missingInputs(analysis, model, inputs) {
  const missing = [];
  const space = inputSpace(inputs);
  const niftiRunCount = inputs.runs.filter((file) => isNiftiFile(file.name)).length;
  const hemi = scientificHemisphere(analysis, model, inputs);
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
  if (analysis === "cf" && hemi === "bi") {
    missing.push("single-hemisphere GIfTI runs (connective fields require lh or rh)");
  }
  if (hasBilateralRuns(inputs) && inputs.roi && !inputs.partner?.roi) {
    const roiSide = hemisphereOf(inputs.roi.name);
    if (roiSide === "lh" || roiSide === "rh") {
      missing.push("a matching bilateral ROI pair (drop both lh and rh labels, or one combined label)");
    }
  }
  if (analysis === "cf") {
    if (space !== "volume" && hemi !== "bi") {
      if (!inputs.template) missing.push("a template map");
      if (!inputs.seed) missing.push("a seed label");
      if (!inputs.surfaces.area) missing.push("a surface area file");
      if (Number(model.Smoothing) > 0 && !inputs.surfaces.white) missing.push("a white surface");
    }
  } else {
    if (!inputs.apertures) missing.push("apertures");
    if (isSubjectHrf(model.Hrf) && !inputs.subjectHrf) missing.push(`the subject HRF ${model.Hrf}.mat`);
    if (isVertexHrf(model.Hrf) && !inputs.vertexHrf) missing.push("vertex-wise HRF maps");
    if (analysis === "prf") {
      const hasSeedInput = Boolean(inputs.seedSource || inputs.seedExtraMaps?.size);
      const modelSeedsNamed = typeof model.Seed_Fine_Fit === "string" && model.Seed_Fine_Fit.trim() !== "";
      if (hasSeedInput || modelSeedsNamed) {
        if (model.Coarse_Fit_Only) {
          missing.push("Coarse fit only turned off (cannot combine with fine-fit seeds)");
        } else if (!hasSeedInput) {
          missing.push(`seed maps (${model.Seed_Fine_Fit})`);
        } else {
          missing.push(...seedMappingProblems(model, inputs.seedSource, inputs.seedMapping, inputs.seedExtraMaps));
        }
      }
    }
  }
  if (space !== "volume" && !hasBilateralRuns(inputs) && hemi === null) {
    missing.push("matching hemispheres (replace conflicting files or clear inputs)");
  }
  return missing;
}

/** Whether two sessions carry the same scientific inputs for the active analysis and model. */
export function sameScientificInputs(a, b, analysis, model) {
  if (a.runs.length !== b.runs.length || a.runs.some((file, index) => file !== b.runs[index])) return false;
  const aPartnerRuns = a.partner?.runs ?? [];
  const bPartnerRuns = b.partner?.runs ?? [];
  if (aPartnerRuns.length !== bPartnerRuns.length || aPartnerRuns.some((file, index) => file !== bPartnerRuns[index])) return false;
  if (a.roi !== b.roi || (a.partner?.roi ?? null) !== (b.partner?.roi ?? null)) return false;
  if (analysis === "cf") {
    if (a.template !== b.template || a.seed !== b.seed || a.surfaces.area !== b.surfaces.area) return false;
    if (Number(model.Smoothing) > 0 && a.surfaces.white !== b.surfaces.white) return false;
    return true;
  }
  const vertexHrfSame = !isVertexHrf(model?.Hrf) || a.vertexHrf === b.vertexHrf;
  if (analysis === "prf") {
    return a.apertures === b.apertures
      && a.subjectHrf === b.subjectHrf
      && vertexHrfSame
      && a.seedSource === b.seedSource
      && a.seedExtraMaps === b.seedExtraMaps
      && a.seedMapping === b.seedMapping;
  }
  return a.apertures === b.apertures && a.subjectHrf === b.subjectHrf && vertexHrfSame;
}

export { hemisphereStem };
