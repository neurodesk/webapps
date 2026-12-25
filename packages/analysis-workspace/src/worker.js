import { sha256 } from "@neurodesk/webapp-components/file-io/hash";
import { csv } from "./tables.js";
import {
  hasUnspecifiedSpatialUnits,
  stripUnitlessWarningFileNames,
  volumeWarnings,
} from "./volume.js";

export async function processFiles(app, contract, analyze, inputs, settings, meta = {}) {
  const operation = contract.operations.analyze;
  for (const [role, spec] of Object.entries(operation.inputs)) {
    const files = inputs[role] ?? [];
    if (files.length < spec.minimum || files.length > spec.maximum || files.some((f) => !f.size)) {
      throw new Error("Check the files for " + spec.description);
    }
  }
  if (
    Object.values(inputs)
      .flat()
      .reduce((n, f) => n + f.size, 0) >
    512 * 1024 * 1024
  )
    throw new Error("Choose at most 512 MiB of input files.");
  const parameters = {};
  for (const [key, spec] of Object.entries(operation.parameters)) {
    const value = settings[key] ?? spec.default;
    if (spec.enum && !spec.enum.includes(value)) throw new Error("Unknown choice for " + spec.description);
    if (
      spec.type !== "string" &&
      (!Number.isFinite(value) ||
        value < spec.minimum ||
        value > spec.maximum ||
        (spec.type === "integer" && !Number.isInteger(value)))
    )
      throw new Error("Check " + spec.description);
    parameters[key] = value;
  }
  // Preserve input identity and ordering without writing filenames into the run record.
  const sources = {};
  const unitlessFiles = [];
  for (const [role, group] of Object.entries(inputs)) {
    sources[role] = [];
    for (const file of group) {
      const buffer = await file.arrayBuffer();
      sources[role].push({ bytes: file.size, sha256: await sha256(buffer) });
      if (await hasUnspecifiedSpatialUnits(buffer)) {
        unitlessFiles.push({ assumedUnitsMm: true, fileName: file.name || "" });
      }
    }
  }
  if (meta?.userOrderedRoles?.length) {
    Object.defineProperty(inputs, "userOrderedRoles", {
      value: meta.userOrderedRoles,
      enumerable: false,
      configurable: true,
    });
  }
  const analysis = await analyze(inputs, parameters);
  const {
    tables,
    images = {},
    files = {},
    note: rawNote = "",
    plot,
    details = {},
  } = analysis;
  const pageUnitWarnings = volumeWarnings(unitlessFiles, { includeFileNames: true });
  const recordUnitWarnings = volumeWarnings(unitlessFiles, { includeFileNames: false });
  const extraPageWarnings = pageUnitWarnings.filter((w) => !rawNote.includes("xyzt_units=0"));
  const note = extraPageWarnings.length ? [rawNote, ...extraPageWarnings].filter(Boolean).join(" ") : rawNote;
  const existingWarnings = Array.isArray(details.warnings) ? details.warnings : [];
  const sanitizedExistingWarnings = existingWarnings.map(stripUnitlessWarningFileNames);
  const addedRecordWarnings = recordUnitWarnings.filter(
    (w) => !sanitizedExistingWarnings.some((e) => String(e).includes("xyzt_units=0"))
  );
  const provenanceWarnings =
    addedRecordWarnings.length || existingWarnings.length
      ? [...sanitizedExistingWarnings, ...addedRecordWarnings]
      : null;
  const provenanceDetails = provenanceWarnings ? { ...details, warnings: provenanceWarnings } : details;
  const provenance = {
    app: app.id,
    version: app.version,
    method: operation.description,
    sources,
    parameters,
    note: stripUnitlessWarningFileNames(note),
    ...provenanceDetails,
  };
  const results = {};
  function add(role, title, payload, ext, extra = {}) {
    const type = operation.artifacts[role].mediaType;
    const file = new File([payload], app.id + "_" + role + "." + ext, { type });
    results[role] = { file, description: title, viewable: !!(extra.table || extra.preview), ...extra };
  }
  for (const [key, t] of Object.entries(tables)) add(key, t.title, csv(t), "csv", { table: t });
  for (const [key, v] of Object.entries(images))
    add(key, v.title, v.bytes, v.extension, { preview: v.preview });
  for (const [key, v] of Object.entries(files)) add(key, v.title, v.bytes, v.extension);
  add("provenance", "Run settings", JSON.stringify(provenance, null, 2) + "\n", "json");
  for (const [role, spec] of Object.entries(operation.artifacts)) {
    if (spec.minimum && !results[role]?.file.size) throw new Error("Missing output " + role);
  }
  return { results, provenance, note, plot };
}

export function analysisWorker(app, contract, analyze) {
  self.onmessage = async ({ data }) => {
    try {
      const result = await processFiles(app, contract, analyze, data.inputs, data.parameters, data.meta);
      const buffers = new Set(
        Object.values(result.results)
          .flatMap((r) => [r.preview?.data.buffer, r.preview?.background?.buffer])
          .filter(Boolean)
      );
      self.postMessage(result, [...buffers]);
    } catch (error) {
      self.postMessage({ error: error.message || String(error) });
    }
  };
}
