// Shared naming, model serialization and analysis provenance for the SamSrf web app and CLI.

export const PROVENANCE_FORMAT = 'samsrf-analysis';
export const PROVENANCE_VERSION = 1;
export const SAMSRF_SOURCE = 'SamSrf (Samuel Schwarzkopf, BSD-3-Clause), commit 41ed1e96, ported to Rust and WebAssembly';

/** The sidecar model JSON written beside an analysis's GIfTI maps. */
export function modelFileName(prefix) {
  return `${prefix}_model.json`;
}

/** The run provenance JSON written beside an analysis's GIfTI maps. */
export function provenanceFileName(prefix) {
  return `${prefix}_provenance.json`;
}

/**
 * The file name written for a map row (matching `exes/samsrf/core/src/export.rs`).
 * Derived polar/eccentricity keep `prefix` verbatim; raw map rows replace spaces across the whole name.
 */
export function mapFileName(prefix, row, ext = 'gii') {
  if (row === 'Polar') return `${prefix}_pol.${ext}`;
  if (row === 'Eccentricity') return `${prefix}_ecc.${ext}`;
  return `${prefix}_${row.toLowerCase()}.${ext}`.replaceAll(' ', '_');
}

export function giiMapFileName(prefix, row) {
  return mapFileName(prefix, row, 'gii');
}

export function niiMapFileName(prefix, row) {
  return mapFileName(prefix, row, 'nii');
}

/**
 * Maps each exported SamSrf row (and derived Polar/Eccentricity) to its actual exported filename,
 * in a deterministic order shared by the web app and CLI.
 */
export function buildMapFiles(prefix, values, exportedFiles, ext = 'gii') {
  const exported = new Set(exportedFiles.map(({ name }) => name));
  const entries = [];
  for (const row of values) {
    const file = mapFileName(prefix, row, ext);
    if (exported.has(file)) entries.push([row, file]);
  }
  for (const derived of ['Polar', 'Eccentricity']) {
    const file = mapFileName(prefix, derived, ext);
    if (exported.has(file)) entries.push([derived, file]);
  }
  return Object.fromEntries(entries);
}

/**
 * Uniform input entry shared by web and CLI provenance: always includes `{ role, name, bytes }`,
 * plus CLI-specific `path` and `sha256` when supplied.
 */
export function inputRecord({ role, name, bytes, path, sha256 }) {
  const entry = { role, name, bytes };
  if (path !== undefined) entry.path = path;
  if (sha256 !== undefined) entry.sha256 = sha256;
  return entry;
}

/**
 * Serializes a SamSrf model JSON object with four-space indentation and a trailing newline,
 * matching SamSrf's Models/Json formatting and the web app's Save model JSON action.
 */
export function serializeModelJson(model) {
  return `${JSON.stringify(model, null, 4)}\n`;
}

/**
 * Builds the provenance record saved alongside SamSrf GIfTI outputs and the lossless file.
 * Preserves the legacy web keys (`arithmeticReference`, `model`, `lossless`) and CLI keys while
 * adding the metadata needed by downstream MATLAB and web visualization tools.
 */
export function buildAnalysisProvenance({
  interface: iface,
  version,
  core,
  analysis,
  prefix,
  model,
  precision,
  exportConvention,
  arithmeticReference,
  options,
  inputs,
  vertices,
  analysedVertices,
  maps,
  mapFiles,
  outputs,
  lossless,
  subjectHrf = null,
  vertexHrf = null,
  seedFineFit = null,
  fineFit = null,
  space = null,
  volume = null,
  wallTimeSeconds,
}) {
  const record = {
    format: PROVENANCE_FORMAT,
    formatVersion: PROVENANCE_VERSION,
    tool: 'samsrf',
    interface: iface,
    version,
    core,
    source: SAMSRF_SOURCE,
    analysis,
    prefix,
    modelFile: modelFileName(prefix),
    model,
    precision,
    exportConvention,
    arithmeticReference,
    options,
    inputs,
    vertices,
    analysedVertices,
    maps,
    mapFiles,
    outputs,
    lossless,
  };
  if (space) record.space = space;
  if (volume) record.volume = volume;
  if (subjectHrf) record.subjectHrf = subjectHrf;
  if (vertexHrf) record.vertexHrf = vertexHrf;
  if (seedFineFit) record.seedFineFit = seedFineFit;
  if (fineFit) record.fineFit = fineFit;
  if (wallTimeSeconds !== undefined) record.wallTimeSeconds = wallTimeSeconds;
  return record;
}
