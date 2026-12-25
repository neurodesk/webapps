import {
  createExampleSelector,
  createFileField,
  createResultList,
  createResultTransfers,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { withTableHandoff } from "./tables.js";
import { buildInputPreview, hasPreviewableInput } from "./preview.js";
import { showImagePreview, showReport, showSlices } from "./view.js";

const $ = (id) => document.getElementById(id);
const INPUT_PREVIEW_ROLE = "__input__";

function compute(makeWorker, inputs, parameters, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = makeWorker();
    const abort = () => finish(signal.reason);
    function finish(error, value) {
      signal.removeEventListener("abort", abort);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = (e) => finish(new Error(e.message || "Worker could not start."));
    worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : null, data);
    try {
      worker.postMessage({ inputs, parameters });
    } catch (error) {
      finish(error);
    }
  });
}

export function createAnalysis({
  app,
  contract,
  examples,
  receive,
  readImageFiles,
  makeWorker,
  inputRequirements,
  toolbar,
  info,
  log,
}) {
  const operation = contract.operations.analyze;
  const fields = {};
  const progress = new ProgressManager();
  let inputs = {};
  let beforeExample;

  function setParameters(parameters = {}) {
    for (const [key, spec] of Object.entries(operation.parameters))
      $(key).value = parameters[key] ?? spec.default;
  }
  let output;
  let stopView;
  let activeViewKind = "empty";
  let currentResultRole = null;
  let controller;
  let generation = 0;
  let previewToken = 0;
  const previewCache = new WeakMap();
  const imports = new Map();
  function cancelImports() {
    for (const pending of imports.values()) pending.abort();
    imports.clear();
  }
  async function readScan(files, signal) {
    const images = await readImageFiles(files, { signal });
    if (images.length !== 1) throw new Error("Choose one NIfTI or one DICOM series per scan field.");
    return images;
  }
  $("viewer").prepend(toolbar);
  $("viewer").append(log);
  const resultSelector = document.createElement("select");
  resultSelector.setAttribute("aria-label", "View result");
  resultSelector.hidden = true;
  toolbar.actions.append(resultSelector);
  resultSelector.onchange = () => view(resultSelector.value);
  $("aboutBtn").onclick = () => info.open("About " + app.title, $("aboutContent"));
  $("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
  bindInfoTooltips(document);

  function view(role) {
    if (role === INPUT_PREVIEW_ROLE) {
      if (!Object.keys(inputs).length) return;
      const prevRole = currentResultRole;
      resultSelector.value = INPUT_PREVIEW_ROLE;
      const pendingPreview = showInputPreview({ allowWithOutput: true });
      const requestToken = previewToken;
      void pendingPreview.then((shown) => {
        if (shown) {
          results.setActive(null);
        } else if (requestToken === previewToken && activeViewKind === "result" && resultSelector.value === INPUT_PREVIEW_ROLE) {
          resultSelector.value = prevRole ?? "";
        }
      });
      return;
    }
    const item = output?.results[role];
    if (!item?.viewable) return;
    previewToken++;
    activeViewKind = "result";
    currentResultRole = role;
    resultSelector.value = role;
    stopView?.();
    stopView = null;
    $("gl1").hidden = !item.preview;
    $("plane").hidden = true;
    $("location").textContent = item.description;
    $("report").hidden = !item.table;
    $("emptyState").hidden = true;
    if (item.table) showReport($("report"), item.table, output.note, role === "metrics" ? output.plot : null);
    if (item.preview) stopView = showSlices($("gl1"), $("plane"), $("location"), item.preview);
    results.setActive(role);
  }
  const results = createResultList({
    element: $("resultList"),
    onView: (role) => {
      view(role);
      if (window.matchMedia("(max-width: 760px)").matches) $("viewer").scrollIntoView({ block: "start" });
    },
    onDownload: (_, result) => downloadFile(result.file),
  });
  const transfers = createResultTransfers(
    $("resultList"),
    { app: app.id, title: app.title },
    (message) => progress.setError(message)
  );
  function clearResults() {
    transfers.render();
    output = null;
    currentResultRole = null;
    resultSelector.hidden = true;
    resultSelector.replaceChildren();
    results.setActive(null);
    results.render();
    $("outputSection").open = false;
  }
  function invalidate() {
    previewToken++;
    clearResults();
    stopView?.();
    stopView = null;
    activeViewKind = "empty";
    $("report").hidden = true;
    $("report").replaceChildren();
    $("plane").hidden = true;
    $("gl1").hidden = true;
    $("emptyState").hidden = false;
    $("gl1").width = 1;
    $("location").textContent = "";
  }
  function currentParameters() {
    return Object.fromEntries(
      Object.entries(operation.parameters).map(([key, spec]) => [
        key,
        spec.type === "string" ? $(key).value : $(key).valueAsNumber,
      ])
    );
  }
  function activeInputRules(params = currentParameters()) {
    const custom = inputRequirements?.(params);
    const activeRoles = custom?.activeRoles ? new Set(custom.activeRoles) : null;
    const requiredRoles = custom?.requiredRoles ? new Set(custom.requiredRoles) : null;
    const activeParameters = custom?.activeParameters ? new Set(custom.activeParameters) : null;
    return { activeRoles, requiredRoles, activeParameters };
  }
  function filterActiveInputs(sourceInputs, activeRoles) {
    if (!activeRoles) return { ...sourceInputs };
    return Object.fromEntries(Object.entries(sourceInputs).filter(([role]) => activeRoles.has(role)));
  }
  function filterActiveParameters(sourceParams, activeParameters) {
    if (!activeParameters) return { ...sourceParams };
    return Object.fromEntries(Object.entries(sourceParams).filter(([key]) => activeParameters.has(key)));
  }
  async function showInputPreview({ allowTable = true, allowWithOutput = false } = {}) {
    if ((output && !allowWithOutput) || !Object.keys(inputs).length) return false;
    const token = ++previewToken;
    const { activeRoles } = activeInputRules();
    const snapshot = filterActiveInputs(inputs, activeRoles);
    if (!Object.keys(snapshot).length) return false;
    let preview;
    try {
      preview = await buildInputPreview(operation.inputs, snapshot, previewCache);
    } catch {
      return false;
    }
    if (token !== previewToken || (output && !allowWithOutput) || !preview) return false;
    if (preview.kind === "table" && !allowTable) return false;
    stopView?.();
    stopView = null;
    activeViewKind = "input";
    if (preview.kind === "slices") {
      $("report").hidden = true;
      $("report").replaceChildren();
      $("emptyState").hidden = true;
      $("gl1").hidden = false;
      stopView = showSlices($("gl1"), $("plane"), $("location"), preview);
      return true;
    } else if (preview.kind === "image") {
      $("report").hidden = true;
      $("report").replaceChildren();
      $("plane").hidden = true;
      $("emptyState").hidden = true;
      $("gl1").hidden = false;
      stopView = showImagePreview($("gl1"), $("location"), preview.file, preview.labelPrefix);
      return true;
    } else if (preview.kind === "table") {
      $("gl1").hidden = true;
      $("plane").hidden = true;
      $("emptyState").hidden = true;
      $("location").textContent = preview.title;
      showReport($("report"), { title: preview.title, columns: preview.columns, rows: preview.rows }, preview.note, null);
      return true;
    }
    return false;
  }
  function sync() {
    const busy = !!controller;
    const { activeRoles, requiredRoles } = activeInputRules();
    const missing = [];
    for (const [role, spec] of Object.entries(operation.inputs)) {
      const active = !activeRoles || activeRoles.has(role);
      const selected = inputs[role] ?? [];
      const field = fields[role];
      const host = $(role + "Slot")?.closest(".nd-field");
      if (host && activeRoles) {
        host.hidden = !active;
        host.inert = !active;
      }
      field.disabled = busy;
      field.setHasFiles(selected.length > 0);
      const info = $(role + "Files");
      info.textContent =
        selected.length > 3
          ? selected.length + " files · " + selected[0].name + " …"
          : selected.map((f) => f.name).join(", ");
      info.hidden = !selected.length;
      const minRequired = !active ? 0 : requiredRoles ? (requiredRoles.has(role) ? Math.max(1, spec.minimum) : spec.minimum) : spec.minimum;
      if (selected.length < minRequired) missing.push(spec.description);
      const clear = $(role + "Clear");
      if (clear) clear.hidden = !selected.length || busy;
    }
    exampleControl.setDisabled(busy);
    for (const key of Object.keys(operation.parameters)) $(key).disabled = busy;
    const validatingCompanions = $("inputSection")?.dataset?.companionValidationPending === "1";
    $("runButton").disabled = busy || imports.size > 0 || missing.length > 0 || validatingCompanions;
    $("emptyState").textContent = missing.length
      ? "Choose " + missing[0]
      : busy
      ? "Analysing…"
      : "Inputs ready · " + operation.title;
    const visibleInputs = filterActiveInputs(inputs, activeRoles);
    const count = Object.values(visibleInputs).flat().length;
    $("fileInfo").hidden = !count;
    $("fileInfo").textContent = count + (count === 1 ? " file selected" : " files selected");
  }
  function failure(error) {
    const message = error.name === "AbortError" ? "Cancelled" : error.message;
    progress.end(message, { success: false });
    if (error.name !== "AbortError") progress.setError(message);
    log.log(message, "error");
  }
  function validate(role, files) {
    if (files.length > operation.inputs[role].maximum || files.some((file) => !file.size)) {
      throw new Error("Check file count and size for " + operation.inputs[role].description);
    }
  }
  const exampleControl = createExampleSelector({
    examples,
    scope: $("controls"),
    fileActions: false,
    onStatus: (message, error) => (error ? progress.setError(message) : progress.setProgress(0, message)),
    onLoad: async (example, { fetchFiles, assertCurrent }) => {
      generation++;
      cancelImports();
      const files = await fetchFiles();
      assertCurrent();
      const next = {};
      for (const entry of example.files) {
        const file = files.find((f) => f.name === entry.name);
        if (!file?.size) throw new Error("Missing " + entry.name);
        (next[entry.role] ??= []).push(file);
      }
      for (const [role, group] of Object.entries(next)) validate(role, group);
      invalidate();
      inputs = next;
      beforeExample ??= Object.fromEntries(Object.keys(operation.parameters).map((key) => [key, $(key).value]));
      setParameters(example.automation?.parameters);
      sync();
      void showInputPreview();
    },
  });
  for (const [role, spec] of Object.entries(operation.inputs)) {
    const scan = spec.type === "neuro:volume";
    const kind =
      spec.type === "neuro:table"
        ? role === "tables"
          ? "dataset"
          : "metadata"
        : spec.type === "neuro:transform"
        ? "protocol"
        : spec.type === "neuro:displacement-field"
        ? "dataset"
        : "image";
    const field = createFileField({
      id: role + "Input",
      label: spec.description,
      multiple: kind === "image" || spec.maximum > 1,
      text: scan
        ? "NIfTI / DICOM"
        : spec.formats.map((format) => (format === "nifti" ? "NIfTI" : format.toUpperCase())).join(" / "),
      kind,
    });
    fields[role] = field;
    let revision = 0;
    async function setFiles(pending) {
      const own = ++revision;
      const current = generation;
      imports.get(role)?.abort();
      imports.delete(role);
      exampleControl.cancel();
      try {
        let files = await pending;
        if (own !== revision || current !== generation || controller) return;
        invalidate();
        // A personal upload or clearing a required input must never inherit a sample's files or acquisition timings.
        // Only clearing an optional companion input preserves the example's primary inputs and settings.
        const { requiredRoles } = activeInputRules();
        const isClearingOptional = files.length === 0 && spec.minimum === 0 && !requiredRoles?.has(role);
        if (beforeExample && !isClearingOptional) {
          setParameters(beforeExample);
          beforeExample = undefined;
          inputs = {};
        }
        delete inputs[role];
        if (scan && files.length) {
          const conversion = new AbortController();
          imports.set(role, conversion);
          sync();
          progress.begin("Reading " + spec.description);
          files = await readScan(files, conversion.signal);
          if (own !== revision || current !== generation || conversion.signal.aborted) return;
          imports.delete(role);
        }
        validate(role, files);
        if (files.length) inputs[role] = files;
        if (beforeExample && !Object.keys(inputs).length) {
          setParameters(beforeExample);
          beforeExample = undefined;
        }
        if (!imports.size) {
          progress.reset(
            files.length ? "Loaded " + files[0].name : Object.keys(inputs).length ? "Ready" : "Drag and drop files"
          );
        }
      } catch (error) {
        if (own === revision && current === generation) failure(error);
      } finally {
        if (own === revision) imports.delete(role);
        if (beforeExample && !Object.keys(inputs).length && !imports.size) {
          setParameters(beforeExample);
          beforeExample = undefined;
        }
        sync();
        if (own === revision && current === generation && !imports.size && !controller) {
          void showInputPreview();
        }
      }
    }
    field.onFiles(setFiles);
    $(role + "Slot").append(field);
    const clear = $(role + "Clear");
    if (clear) clear.onclick = () => setFiles(Promise.resolve([]));
  }
  $("exampleControl").append(exampleControl);
  $("inputSection")?.addEventListener("nd-companion-validation-settled", () => sync());
  $("taskSection").addEventListener("input", () => {
    invalidate();
    progress.reset("Settings changed");
    sync();
    void showInputPreview({ allowTable: false });
  });
  let runStarting = false;
  async function awaitCompanionValidation(signal) {
    while ($("inputSection")?.__ndCompanionValidationPromise) {
      const pending = $("inputSection").__ndCompanionValidationPromise;
      if (signal) {
        await new Promise((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
          pending.finally(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await pending;
      }
      signal?.throwIfAborted();
      if (controller) throw new Error("An analysis is in progress.");
    }
  }
  async function run(request = {}) {
    if (controller || runStarting) throw new Error("An analysis is in progress.");
    request.signal?.throwIfAborted();
    runStarting = true;
    try {
      await awaitCompanionValidation(request.signal);
    } finally {
      runStarting = false;
    }
    if (controller) throw new Error("An analysis is in progress.");
    request.signal?.throwIfAborted();
    generation++;
    cancelImports();
    exampleControl.cancel();
    const wasResult = activeViewKind === "result";
    if (request.inputs) {
      inputs = { ...request.inputs };
      beforeExample = undefined;
      setParameters(request.parameters);
    }
    if (request.inputs || wasResult) invalidate();
    else clearResults();
    controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    sync();
    if (wasResult && !request.inputs && Object.keys(inputs).length) void showInputPreview();
    progress.begin("Analysing…");
    try {
      const rawParameters = currentParameters();
      const { activeRoles, requiredRoles, activeParameters } = activeInputRules(rawParameters);
      const runInputs = filterActiveInputs(inputs, activeRoles);
      const runParameters = filterActiveParameters(rawParameters, activeParameters);
      if (requiredRoles) {
        for (const role of requiredRoles) {
          if (!runInputs[role]?.length) {
            throw new Error("Choose " + operation.inputs[role].description + " before running.");
          }
        }
      }
      const result = await compute(makeWorker, runInputs, runParameters, signal);
      signal.throwIfAborted();
      output = result;
      results.render(Object.fromEntries(Object.entries(result.results).map(([role, item]) => [role, withTableHandoff(item)])));
      const actions = [];
      if (app.id === "roi-statistics") {
        actions.push({
          target: "radiomics",
          title: "Radiomics",
          files: [inputs.image[0], inputs.labels[0]],
        });
      }
      transfers.render(actions);
      for (const [role, r] of Object.entries(result.results)) {
        if (r.viewable) resultSelector.add(new Option(r.description, role));
      }
      if (hasPreviewableInput(operation.inputs, runInputs)) {
        resultSelector.add(new Option("Input preview", INPUT_PREVIEW_ROLE));
      }
      resultSelector.hidden = resultSelector.options.length < 2;
      $("outputSection").open = true;
      const initialRole = output.results.metrics?.viewable
        ? "metrics"
        : Object.entries(output.results).find(([, r]) => r.viewable)?.[0];
      if (initialRole) view(initialRole);
      progress.end("Analysis complete");
      log.log(result.note || "Analysis complete");
      return {
        artifacts: Object.entries(result.results).map(([role, item]) => ({ role, file: item.file })),
        provenance: result.provenance,
      };
    } catch (error) {
      failure(error);
      throw error;
    } finally {
      controller = null;
      sync();
      if (!output && Object.keys(inputs).length && activeViewKind !== "input") void showInputPreview();
    }
  }
  $("runButton").onclick = () => run().catch(() => {});
  $("cancelButton").onclick = () => {
    controller?.abort();
    if (imports.size) {
      generation++;
      cancelImports();
      progress.end("Cancelled", { success: false });
      sync();
    }
    exampleControl.cancel();
  };
  window.addEventListener("pagehide", () => {
    controller?.abort();
    cancelImports();
    exampleControl.cancel();
  });
  registerAppAutomation({
    app: app.id,
    convertDicom: readImageFiles,
    operations: { analyze: run },
  });
  sync();
  if (receive) {
    const initial = generation;
    receive()
      .then((incoming) => {
        if (!incoming || controller || generation !== initial || Object.keys(inputs).length) return;
        for (const [key, files] of Object.entries(incoming)) validate(key, files);
        inputs = incoming;
        sync();
        progress.reset(inputs.fixed ? "Transforms ready. Choose a moving image." : "Image loaded");
        void showInputPreview();
      })
      .catch(failure);
  }
}
