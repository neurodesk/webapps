// The NeuroFlow core, vendored as WebAssembly, checks workflows against the tool
// catalog. DOM-independent: tests pass the .wasm bytes, the page passes its URL.
import init, { validate_workflow_with_tools_json } from "../vendor/neuroflow/neuroflow_wasm.js";
import { workflowIssues } from "./model.js";

export async function createValidator(tools, wasm) {
  await init({ module_or_path: wasm });
  const fullCatalog = JSON.stringify(tools);
  const byKey = new Map();
  let hasMalformedTool = false;
  const addKey = (key, idx) => {
    const list = byKey.get(key);
    if (list) list.push(idx);
    else byKey.set(key, [idx]);
  };
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    if (
      !tool || typeof tool !== "object" || typeof tool.id !== "string" || !tool.id ||
      !tool.inputs || typeof tool.inputs !== "object" || Array.isArray(tool.inputs) ||
      !tool.outputs || typeof tool.outputs !== "object" || Array.isArray(tool.outputs)
    ) {
      hasMalformedTool = true;
      continue;
    }
    addKey(tool.id, i);
    const ver = typeof tool.version === "string" && tool.version ? tool.version : null;
    if (ver) addKey(`${tool.id}@${ver}`, i);
    if (typeof tool.name === "string" && tool.name) {
      addKey(tool.name, i);
      if (ver) addKey(`${tool.name}@${ver}`, i);
    }
  }
  let cachedKey = null;
  let cachedCatalog = fullCatalog;
  const catalogFor = doc => {
    if (hasMalformedTool || !tools.length) return fullCatalog;
    if (!doc || typeof doc !== "object" || !doc.steps || typeof doc.steps !== "object" || Array.isArray(doc.steps)) {
      return fullCatalog;
    }
    const steps = Object.values(doc.steps);
    if (!steps.length) return fullCatalog;
    const matched = new Set();
    for (const step of steps) {
      if (!step || typeof step !== "object" || typeof step.tool !== "string" || !step.tool) {
        return fullCatalog;
      }
      const indices = byKey.get(step.tool);
      if (!indices) return fullCatalog;
      for (const idx of indices) matched.add(idx);
    }
    if (!matched.size) return fullCatalog;
    const sortedIndices = [...matched].sort((a, b) => a - b);
    const key = sortedIndices.join(",");
    if (key !== cachedKey) {
      cachedCatalog = JSON.stringify(sortedIndices.map(idx => tools[idx]));
      cachedKey = key;
    }
    return cachedCatalog;
  };
  return doc => {
    try {
      const core = JSON.parse(validate_workflow_with_tools_json(JSON.stringify(doc), catalogFor(doc)));
      const checked = new Set((core.issues ?? []).filter(issue => issue.code === "constant-invalid").map(issue => issue.path));
      const builder = builderIssues(doc, tools).filter(issue => !(issue.code === "constant-invalid" && checked.has(issue.path)));
      const issues = [...(core.issues ?? []), ...builder];
      return { ...core, issues, ok: core.ok && !issues.some(issue => issue.severity === "error") };
    } catch (error) {
      return { ok: false, issues: [{ severity: "error", message: String(error?.message ?? error), path: "" }] };
    }
  };
}

// A builder check that throws must not hide the core's own issues.
function builderIssues(doc, tools) {
  try {
    return workflowIssues(doc, tools);
  } catch (error) {
    return [{ severity: "error", path: "", message: `Builder checks failed: ${String(error?.message ?? error)}` }];
  }
}

/** The aggregated registry index and every tool it lists, loaded in one request. */
export async function loadCatalog(base, fetcher = fetch) {
  const response = await fetcher(new URL("neuroflow-catalog.json", base));
  if (!response.ok) throw new Error(`neuroflow-catalog.json: HTTP ${response.status}`);
  const payload = await response.json();
  if (
    !payload || typeof payload !== "object"
    || !payload.index || typeof payload.index !== "object"
    || !Array.isArray(payload.index.tools)
    || !Array.isArray(payload.tools)
  ) {
    throw new Error("neuroflow-catalog.json: malformed catalog payload");
  }
  if (payload.tools.length !== payload.index.tools.length) {
    throw new Error(`neuroflow-catalog.json: expected ${payload.index.tools.length} tools, got ${payload.tools.length}`);
  }
  const seen = new Set();
  for (const tool of payload.tools) {
    if (!tool || typeof tool !== "object" || typeof tool.id !== "string" || !tool.id) {
      throw new Error("neuroflow-catalog.json: malformed tool entry");
    }
    if (seen.has(tool.id)) {
      throw new Error(`neuroflow-catalog.json: duplicate tool ${tool.id}`);
    }
    seen.add(tool.id);
  }
  return { index: payload.index, tools: payload.tools };
}
