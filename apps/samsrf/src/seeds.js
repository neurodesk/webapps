// Pure helpers for fine-fit seed mapping and vertex-wise HRF state in the SamSrf web app.
// No DOM dependencies so the logic is unit-tested under Node.
import {
  VERTEX_HRF_PARAMS,
  autoSeedMapping,
  fineParamNames,
} from "@neurodesk/samsrf";
import { isFitHrf, isSubjectHrf, isVertexHrf } from "@neurodesk/samsrf/inputs";

const NON_PARAMETER_ROWS = new Set(["r^2", "nr^2", "noise ceiling"]);
const AUTO_SEED = Symbol("autoSeed");

function markAutoSeed(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const copy = { ...entry };
  Object.defineProperty(copy, AUTO_SEED, { value: true });
  return copy;
}

function isAutoSeed(entry) {
  return Boolean(entry && typeof entry === "object" && entry[AUTO_SEED] === true);
}

/**
 * Turns a completed or loaded SamSrf result into an immutable map-set snapshot that survives
 * subsequent model/preset switches (which clear the live `result` preview).
 */
export function snapshotFromResult(result) {
  if (!result?.merged?.maps?.values?.length || !(result.merged.maps.data instanceof Float64Array)) {
    return null;
  }
  const { values, vertices, data } = result.merged.maps;
  const copy = Float64Array.from(data);
  const maps = new Map();
  values.forEach((name, row) => {
    maps.set(name, copy.subarray(row * vertices, (row + 1) * vertices));
  });
  const hasImaginary = Boolean(result.merged.imaginary && result.merged.imaginary.some((v) => v !== 0));
  return {
    label: result.outName ?? "last_results",
    space: result.space ?? "surface",
    hemisphere: result.hemisphere ?? "srf",
    nvertLh: result.nvertLh ?? null,
    vertices,
    values: [...values],
    data: copy,
    maps,
    volume: result.volume ?? null,
    sources: [result.outName ?? "last_results"],
    hasImaginary,
    precision: result.mapsPrecision ?? "float64",
  };
}

/** Whether a map-set snapshot contains all 5 canonical HRF fit rows (accepting R/U for AmpRat). */
export function hasVertexHrfRows(mapSet) {
  if (!mapSet?.values?.length) return false;
  const lower = new Set(mapSet.values.map((name) => name.toLowerCase()));
  return lower.has("rlat")
    && lower.has("ulat")
    && lower.has("rdisp")
    && lower.has("udisp")
    && (lower.has("amprat") || lower.has("r/u") || lower.has("r_u"));
}

/**
 * Returns a safe `Model.Hrf` string for vertex-wise HRF maps (never empty, never `"Inf"`,
 * never starting with `hrf_` which SamSrf treats as an old-school `hrf_*.mat` subject fit).
 */
export function safeVertexHrfModelName(label) {
  const clean = String(label ?? "").trim().replace(/\.(zip|bin|gii|nii\.gz|nii)$/i, "");
  if (!clean || isFitHrf(clean)) return "vertex_hrf";
  if (isSubjectHrf(clean)) return `maps_${clean}`;
  return isVertexHrf(clean) ? clean : "vertex_hrf";
}

/** Rows from a map set that can be chosen as parameter seeds (excluding R²/Noise Ceiling). */
export function selectableSourceRows(mapSet) {
  if (!mapSet?.values?.length) return [];
  return mapSet.values.filter((name) => !NON_PARAMETER_ROWS.has(name.toLowerCase()));
}

/**
 * Reconciles an existing seed mapping against a (possibly changed) model, source map set, or
 * extra individual map files: preserves explicit user choices (including explicit clears) while
 * recomputing automatic defaults whenever the model changes.
 */
export function reconcileSeedMapping(model, mapSet, previousMapping = {}, extraMaps = new Map()) {
  const auto = autoSeedMapping(model, mapSet?.values ?? []);
  const { base, optional } = fineParamNames(model);
  const optionalSet = new Set(optional);
  const sourceLookup = new Set((mapSet?.values ?? []).map((name) => name.toLowerCase()));
  const extraLookup = extraMaps instanceof Map ? extraMaps : new Map(Object.entries(extraMaps ?? {}));
  const next = {};

  for (const param of [...base, ...optional]) {
    const prev = previousMapping?.[param];
    if (prev && typeof prev === "object" && !isAutoSeed(prev)) {
      if (prev.mode === "unset") {
        next[param] = { mode: "unset" };
        continue;
      }
      if (prev.mode === "constant") {
        next[param] = { mode: "constant", value: prev.value };
        continue;
      }
      if (prev.mode === "source" && prev.source && sourceLookup.has(prev.source.toLowerCase())) {
        next[param] = { mode: "source", source: prev.source, scale: prev.scale ?? 1 };
        continue;
      }
      if (prev.mode === "file" && prev.file && extraLookup.has(prev.file)) {
        next[param] = { mode: "file", file: prev.file, scale: prev.scale ?? 1 };
        continue;
      }
      if (prev.mode === "default" && optionalSet.has(param)) {
        next[param] = { mode: "default" };
        continue;
      }
    }
    next[param] = markAutoSeed(auto[param]);
  }
  return next;
}

/**
 * Returns human-readable validation problems for the active seed configuration, or `[]` when valid.
 */
export function seedMappingProblems(model, mapSet, mapping, extraMaps = new Map()) {
  const { base, optional } = fineParamNames(model);
  const problems = [];
  const unset = [];
  const invalid = [];
  const extraLookup = extraMaps instanceof Map ? extraMaps : new Map(Object.entries(extraMaps ?? {}));
  const sourceLookup = new Set((mapSet?.values ?? []).map((name) => name.toLowerCase()));

  for (const param of base) {
    const entry = mapping?.[param];
    if (!entry || entry.mode === "unset" || entry.mode === "default") {
      unset.push(param);
    } else if (entry.mode === "constant") {
      if (!Number.isFinite(Number(entry.value))) invalid.push(param);
    } else if (entry.mode === "source") {
      if (!mapSet || !sourceLookup.has(String(entry.source ?? "").toLowerCase()) || !Number.isFinite(Number(entry.scale ?? 1))) {
        invalid.push(param);
      }
    } else if (entry.mode === "file") {
      if (!extraLookup.has(entry.file) || !Number.isFinite(Number(entry.scale ?? 1))) {
        invalid.push(param);
      }
    } else {
      invalid.push(param);
    }
  }
  for (const param of optional) {
    const entry = mapping?.[param];
    if (!entry || entry.mode === "default" || entry.mode === "unset") continue;
    if (entry.mode === "constant" && !Number.isFinite(Number(entry.value))) invalid.push(param);
    else if (entry.mode === "source" && (!mapSet || !sourceLookup.has(String(entry.source ?? "").toLowerCase()) || !Number.isFinite(Number(entry.scale ?? 1)))) invalid.push(param);
    else if (entry.mode === "file" && (!extraLookup.has(entry.file) || !Number.isFinite(Number(entry.scale ?? 1)))) invalid.push(param);
  }
  if (unset.length) problems.push(`seed values for ${unset.join(", ")}`);
  if (invalid.length) problems.push(`valid seed settings for ${invalid.join(", ")}`);
  return problems;
}

/** Concise one-line description of the active seed source (kept ≤ 90 chars). */
export function describeSeedSource(mapSet, extraMaps = new Map()) {
  const parts = [];
  if (mapSet) {
    const unit = mapSet.space === "volume" ? "voxels" : "vertices";
    parts.push(`${mapSet.label} (${mapSet.values.length} maps, ${mapSet.vertices} ${unit})`);
    if (mapSet.hasImaginary) parts.push("real parts only");
  }
  const extraCount = extraMaps instanceof Map ? extraMaps.size : Object.keys(extraMaps ?? {}).length;
  if (extraCount > 0) parts.push(`${extraCount} extra map${extraCount === 1 ? "" : "s"}`);
  const text = parts.join(" · ");
  return text.length > 88 ? `${text.slice(0, 85)}…` : text;
}

/** Concise one-line description of the loaded vertex-wise HRF maps (kept ≤ 90 chars). */
export function describeVertexHrf(vertexHrf) {
  if (!vertexHrf) return "";
  const unit = vertexHrf.space === "volume" ? "voxels" : "vertices";
  const text = `${vertexHrf.label} (${VERTEX_HRF_PARAMS.length} HRF maps, ${vertexHrf.vertices} ${unit})`;
  return text.length > 88 ? `${text.slice(0, 85)}…` : text;
}
