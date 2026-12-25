import { sha256 } from "@neurodesk/webapp-components/file-io/hash";
import { csv } from "./tables.js";
import { collectUnitlessWarnings } from "./volume.js";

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
  for (const [role, group] of Object.entries(inputs)) {
    sources[role] = [];
    for (const file of group) {
      sources[role].push({ bytes: file.size, sha256: await sha256(await file.arrayBuffer()) });
    }
  }
  if (meta?.userOrderedRoles?.length) {
    Object.defineProperty(inputs, "userOrderedRoles", {
      value: meta.userOrderedRoles,
      enumerable: false,
      configurable: true,
    });
  }
  const { value: analysis, warnings: unitWarnings } = await collectUnitlessWarnings(() =>
    analyze(inputs, parameters)
  );
  const {
    tables,
    images = {},
    files = {},
    note: rawNote = "",
    plot,
    details = {},
  } = analysis;
  const extraWarnings = unitWarnings.filter((w) => !rawNote.includes("xyzt_units=0"));
  const note = extraWarnings.length ? [rawNote, ...extraWarnings].filter(Boolean).join(" ") : rawNote;
  const existingWarnings = Array.isArray(details.warnings) ? details.warnings : [];
  const addedDetailsWarnings = unitWarnings.filter(
    (w) => !existingWarnings.some((e) => String(e).includes("xyzt_units=0"))
  );
  const provenanceDetails = addedDetailsWarnings.length
    ? { ...details, warnings: [...existingWarnings, ...addedDetailsWarnings] }
    : details;
  const provenance = {
    app: app.id,
    version: app.version,
    method: operation.description,
    sources,
    parameters,
    note,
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
