import {
  createExampleSelector,
  createFileField,
  createResultList,
  createResultTransfers,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { bindPrimaryCompanionGuard } from "./companions.js";
import { withTableHandoff } from "./tables.js";
import { buildInputPreview, hasPreviewableInput } from "./preview.js";
import { showImagePreview, showReport, showSlices } from "./view.js";
import { describeSplitVolumes, niftiStem, stackMultiContrastVolumes } from "./dicom-stack.js";

const $ = (id) => document.getElementById(id);
const INPUT_PREVIEW_ROLE = "__input__";

export function repetitionTimeMs(metadata) {
  const seconds = metadata.RepetitionTimeExcitation ?? metadata.RepetitionTime;
  if (seconds == null) return metadata.RepetitionTimeMs;
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

function compute(makeWorker, inputs, parameters, signal, meta) {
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
      worker.postMessage({ inputs, parameters, meta });
    } catch (error) {
      finish(error);
    }
  });
}

function prefillsForStacked(stacked, parameters) {
  const updates = [];
  const listParam =
    stacked.key === "EchoTime"
      ? ["times", "echoTimesMs", "timesMs"].find((name) => Object.hasOwn(parameters, name))
      : stacked.key === "InversionTime"
      ? Object.hasOwn(parameters, "inversionTimesMs")
        ? "inversionTimesMs"
        : null
      : stacked.key === "FlipAngle"
      ? Object.hasOwn(parameters, "flipAnglesDeg")
        ? "flipAnglesDeg"
        : null
      : null;
  if (listParam) {
    updates.push({ param: listParam, value: stacked.values.join(",") });
  } else if (stacked.key === "EchoTime" && Object.hasOwn(parameters, "echoSpacingMs") && stacked.echoSpacingMs != null) {
    updates.push({ param: "echoSpacingMs", value: String(stacked.echoSpacingMs) });
  }
  if (stacked.key === "FlipAngle" && Object.hasOwn(parameters, "mode")) {
    const modeSpec = parameters.mode;
    if (modeSpec.enum?.includes("vfa")) {
      updates.push({ param: "mode", value: "vfa" });
    }
    if (Object.hasOwn(parameters, "trMs") && stacked.trMs != null) {
      const trSpec = parameters.trMs;
      if (stacked.trMs >= (trSpec.minimum ?? 0) && stacked.trMs <= (trSpec.maximum ?? Infinity)) {
        updates.push({ param: "trMs", value: String(stacked.trMs) });
      }
    }
  } else if (stacked.key === "InversionTime" && Object.hasOwn(parameters, "mode")) {
    const modeSpec = parameters.mode;
    if (modeSpec.enum?.includes("ir") && $("mode")?.value === "vfa") {
      updates.push({ param: "mode", value: "ir" });
    }
  }
  return updates;
}

export function createAnalysis({
  app,
  contract,
  examples,
  receive,
  readImageFiles,
  makeWorker,
  inputRequirements,
  visibleWhen = null,
  canRun = null,
  onSync = null,
  roleConfig = {},
  resultTransfers = null,
  defaultWhenBlank = [],
  companionRoles = [],
  companions = null,
  scanParameters = {},
  sidecarParameters,
  pairedParameters,
  orderFiles,
  toolbar,
  info,
  log,
}) {
  const operation = contract.operations.analyze;
  const fields = {};
  const progress = new ProgressManager();
  const allRoles = Object.keys(operation.inputs);
  const primaryRoles = companions?.primaryRoles?.length
    ? [...companions.primaryRoles]
    : companions && allRoles.length
    ? [allRoles[0]]
    : [];
  const effectiveCompanionRoles = Array.from(
    new Set([
      ...companionRoles,
      ...(companions?.preserveExampleOnCompanionEdit
        ? allRoles.filter((role) => !primaryRoles.includes(role))
        : []),
    ])
  );
  const undoParamIds = companions?.undoParameters === true
    ? Object.keys(operation.parameters)
    : Array.isArray(companions?.undoParameters)
    ? companions.undoParameters
    : [];
  let inputs = {};
  let beforeExample;
  let undoParamsSnapshot = null;
  let activeParamsSnapshot = null;
  let undoRestoring = false;
  let undoPendingCount = 0;
  let inputsTrustedForUndo = true;
  let batchPending = false;
  let batchTouchedRoles = new Set();
  let batchPrevInputs = {};
  let batchPrevParams = null;
  let slotDropPending = false;
  let companionGuard = null;

  const hasInput = (role) => Boolean(inputs[role]?.length);
  const reportInputFiles = (role, files, extra = {}) => {
    const input = fields[role]?.input;
    if (!input || typeof input.dispatchEvent !== "function") return;
    input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
  };
  const captureParamSnapshot = (ids = undoParamIds) => {
    if (!ids.length) return null;
    const snap = {};
    for (const id of ids) {
      const el = $(id);
      if (el) snap[id] = el.value;
    }
    return snap;
  };
  const applyParamSnapshot = (snap) => {
    if (!snap) return;
    for (const [id, value] of Object.entries(snap)) {
      const el = $(id);
      if (el && value !== undefined && el.value !== value) {
        el.value = value;
      }
    }
  };
  const applyParamResets = () => {
    const resets = companions?.resetParametersOnPrimaryChange;
    if (!resets) return;
    for (const [id, value] of Object.entries(resets)) {
      const el = $(id);
      if (el && el.value !== String(value)) {
        el.value = String(value);
      }
    }
  };
  const withdrawUndo = () => {
    undoParamsSnapshot = null;
    document.querySelector(".nd-status-undo")?.remove();
  };

  function setParameters(parameters = {}) {
    for (const [key, spec] of Object.entries(operation.parameters))
      $(key).value = parameters[key] ?? spec.default ?? "";
  }
  let output;
  let stopView;
  let activeViewKind = "empty";
  let currentResultRole = null;
  let controller;
  let generation = 0;
  let previewToken = 0;
  let loadError = false;
  const userOrdered = new Set();
  const orderWarnings = new Map();
  const previewCache = new WeakMap();
  // Associate metadata with the actual file so replacement or cancellation cannot
  // pair a new echo with a stale sidecar from the same input slot.
  const scanMetadata = new WeakMap();
  let beforePairDrop;
  function pairedPrefills(role, scan) {
    if (!pairedParameters || !scanParameters[role]) return [];
    if (scan) scanMetadata.set(scan.files[0], scan.metadata);
    const metadata = Object.fromEntries(Object.entries(inputs).map(([key, files]) => [key, scanMetadata.get(files[0])]));
    return validPrefills(pairedParameters(metadata)).filter(({ param }) => scanParameters[role].includes(param));
  }
  function validPrefills(settings) {
    const prefills = [];
    for (const [param, value] of Object.entries(settings)) {
      const field = operation.parameters[param];
      if (field.type === "string" ? typeof value === "string" :
          Number.isFinite(value) && value >= field.minimum && value <= field.maximum) {
        prefills.push({ param, value });
      }
    }
    return prefills;
  }
  const imports = new Map();
  function cancelImports() {
    for (const pending of imports.values()) pending.abort();
    imports.clear();
  }
  async function readScan(role, spec, files, signal) {
    const outputs = await readImageFiles(files, { signal, niftiOnly: false });
    // The converter returns generated JSON but leaves direct NIfTI sidecars out.
    const direct = files.filter((file) => /\.json$/i.test(file.name));
    const images = files.filter((file) => /\.nii(\.gz)?$/i.test(file.name));
    const matching = direct.filter((file) => images.some((image) => niftiStem(image.name) === niftiStem(file.name)));
    return prepareScan(role, spec, [...outputs, ...matching.filter((file) => !outputs.includes(file))]);
  }
  async function prepareScan(role, spec, outputs) {
    const sidecars = new Map();
    const niftis = [];
    const allowTiff = Array.isArray(spec.formats) && spec.formats.includes("tiff");
    for (const file of outputs) {
      const name = file?.name || "";
      if (/\.json$/i.test(name)) {
        const stem = niftiStem(name);
        sidecars.set(stem, sidecars.has(stem) ? null : file);
      } else if (/\.nii(\.gz)?$/i.test(name) || (allowTiff && /\.tiff?$/i.test(name))) {
        niftis.push(file);
      }
    }
    if (niftis.length === 1) {
      const sidecar = sidecars.get(niftiStem(niftis[0].name));
      if (sidecar && (sidecarParameters || pairedParameters) && scanParameters[role]) {
        const metadata = await sidecar.text().then(JSON.parse).catch(() => null);
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
          throw new Error("Invalid " + sidecar.name + ". Correct its JSON or load the scan without it.");
        }
        const settings = await sidecarParameters?.(role, metadata, niftis[0]) ?? {};
        return { files: niftis, metadata, prefills: validPrefills(settings), note: null };
      }
      return { files: niftis, prefills: [], note: null };
    }
    if (!niftis.length) {
      throw new Error("Choose one NIfTI or one DICOM series per scan field.");
    }
    const expects4D = /\b4D\b/i.test(spec.description) || role === "echoes";
    if (!expects4D) {
      const split = await describeSplitVolumes(niftis, sidecars);
      if (split.isMixedMagnitudePhase) {
        throw new Error(
          "This DICOM series mixes magnitude and phase volumes. Choose a single 3D volume for " +
            spec.description +
            "."
        );
      }
      if (split.isMultiEcho) {
        throw new Error(
          "This DICOM series was split into " +
            split.count +
            " echoes. Choose a single 3D volume for " +
            spec.description +
            "."
        );
      }
      throw new Error("Choose one NIfTI or one DICOM series per scan field (found " + niftis.length + " volumes).");
    }
    const stacked = await stackMultiContrastVolumes(niftis, sidecars, { role, description: spec.description });
    const prefills = prefillsForStacked(stacked, operation.parameters);
    const detail = prefills.length
      ? " (" + prefills.map((p) => p.param + "=" + p.value).join(", ") + ")"
      : stacked.key === "EchoTime" && Object.hasOwn(operation.parameters, "echoSpacingMs") && stacked.echoSpacingMs == null
      ? " (non-uniform echo spacing; verify echoSpacingMs)"
      : "";
    const note =
      "Stacked " +
      stacked.count +
      " " +
      stacked.label +
      detail +
      (stacked.note ? ". " + stacked.note : "");
    return { files: [stacked.file], prefills, note, count: stacked.count, label: stacked.label };
  }
  function applyInitialOrder(role, files) {
    orderWarnings.delete(role);
    userOrdered.delete(role);
    if (!orderFiles?.[role] || files.length < 2) return files;
    const ordered = orderFiles[role](files);
    if (ordered.warning) orderWarnings.set(role, ordered.warning);
    return ordered.files;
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
        spec.type === "string" ? $(key).value :
          defaultWhenBlank.includes(key) && !$(key).value ? spec.default : $(key).valueAsNumber,
      ])
    );
  }
  function activeInputRules(params = currentParameters()) {
    const custom = inputRequirements?.(params, { inputs, hasInput });
    const activeRoles = custom?.activeRoles ? new Set(custom.activeRoles) : null;
    const requiredRoles = custom?.requiredRoles ? new Set(custom.requiredRoles) : null;
    let activeParameters = custom?.activeParameters ? new Set(custom.activeParameters) : null;
    if (!activeParameters && visibleWhen) {
      const ctx = { params, inputs, hasInput, activeRoles, requiredRoles };
      activeParameters = new Set(
        Object.keys(operation.parameters).filter(
          (key) => !Object.hasOwn(visibleWhen, key) || Boolean(visibleWhen[key](ctx))
        )
      );
    }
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
    } catch (error) {
      // Scalar analyses can read NIfTI-2 even though the preview frame reader cannot.
      if (token === previewToken && !controller && !imports.size && !output && !loadError &&
          error.message === "Input must be a NIfTI-1 image.") {
        progress.reset("NIfTI-2 loaded. Preview requires NIfTI-1.");
      }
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
  function renderOrderList(info, role, selected, busy) {
    info.replaceChildren();
    const list = document.createElement("div");
    list.setAttribute("role", "list");
    list.setAttribute("aria-label", "Visit order");
    selected.forEach((file, index) => {
      const row = document.createElement("div");
      row.className = "nd-volume-toggle";
      row.setAttribute("role", "listitem");
      const label = document.createElement("span");
      label.className = "nd-stage-label";
      label.textContent = index + 1 + ". " + file.name;
      const up = document.createElement("button");
      up.type = "button";
      up.className = "nd-btn-icon nd-btn-icon-sm";
      up.textContent = "↑";
      up.setAttribute("aria-label", "Move " + file.name + " earlier");
      up.disabled = busy || index === 0;
      up.onclick = () => moveFile(role, index, index - 1);
      const down = document.createElement("button");
      down.type = "button";
      down.className = "nd-btn-icon nd-btn-icon-sm";
      down.textContent = "↓";
      down.setAttribute("aria-label", "Move " + file.name + " later");
      down.disabled = busy || index === selected.length - 1;
      down.onclick = () => moveFile(role, index, index + 1);
      row.append(label, up, down);
      list.append(row);
    });
    info.append(list);
    const warning = orderWarnings.get(role);
    if (warning) {
      const warn = document.createElement("span");
      warn.textContent = warning;
      info.append(warn);
    }
  }
  function moveFile(role, from, to) {
    const list = inputs[role];
    if (!list || from < 0 || to < 0 || from >= list.length || to >= list.length) return;
    const next = [...list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    inputs[role] = next;
    userOrdered.add(role);
    orderWarnings.delete(role);
    invalidate();
    progress.reset("Visit order updated");
    sync();
    const info = $(role + "Files");
    const preferredLabel = "Move " + item.name + (to < from ? " earlier" : " later");
    const fallbackLabel = "Move " + item.name + (to < from ? " later" : " earlier");
    const buttons = [...info.querySelectorAll("button")];
    const target =
      buttons.find((btn) => btn.getAttribute("aria-label") === preferredLabel && !btn.disabled) ??
      buttons.find((btn) => btn.getAttribute("aria-label") === fallbackLabel && !btn.disabled);
    target?.focus();
    void showInputPreview();
  }
  function sync() {
    const busy = !!controller;
    const params = currentParameters();
    const { activeRoles, requiredRoles, activeParameters } = activeInputRules(params);
    const missing = [];
    for (const [role, spec] of Object.entries(operation.inputs)) {
      const active = !activeRoles || activeRoles.has(role);
      const selected = inputs[role] ?? [];
      const field = fields[role];
      const host = $(role + "Slot")?.closest(".nd-field");
      if (host && activeRoles) {
        host.hidden = !active;
        host.inert = !active && roleConfig[role]?.inertWhenInactive !== false;
      }
      field.disabled = busy;
      field.setHasFiles(selected.length > 0);
      const info = $(role + "Files");
      const minRequired = !active ? 0 : requiredRoles ? (requiredRoles.has(role) ? Math.max(1, spec.minimum) : spec.minimum) : spec.minimum;
      const shortCount = selected.length > 0 && selected.length < minRequired;
      if (orderFiles?.[role] && selected.length > 1) {
        renderOrderList(info, role, selected, busy);
      } else {
        const baseText =
          selected.length > 3
            ? selected.length + " files · " + selected[0].name + " …"
            : selected.map((f) => f.name).join(", ");
        info.textContent = shortCount
          ? baseText + " · Choose at least " + minRequired + " files"
          : baseText;
      }
      info.hidden = !selected.length;
      if (selected.length < minRequired) {
        missing.push(
          shortCount
            ? "at least " + minRequired + " files for " + spec.description
            : spec.description
        );
      }
      const clear = $(role + "Clear");
      if (clear) clear.hidden = !selected.length || busy;
    }
    const syncCtx = { params, inputs, hasInput, activeRoles, requiredRoles, activeParameters, missing, busy };
    if (visibleWhen || activeParameters) {
      for (const [key, spec] of Object.entries(operation.parameters)) {
        const visible =
          visibleWhen && Object.hasOwn(visibleWhen, key)
            ? Boolean(visibleWhen[key](syncCtx))
            : activeParameters
            ? activeParameters.has(key)
            : true;
        const fieldEl = $(key)?.closest?.(".nd-field");
        if (fieldEl && fieldEl.hidden !== !visible) fieldEl.hidden = !visible;
        if (!visible && spec.type !== "string" && spec.default != null) {
          const inputEl = $(key);
          if (inputEl) {
            const val = inputEl.valueAsNumber;
            const outOfRange =
              !Number.isFinite(val) ||
              (spec.minimum !== undefined && val < spec.minimum) ||
              (spec.maximum !== undefined && val > spec.maximum);
            if (outOfRange) inputEl.value = String(spec.default);
          }
        }
      }
      if (visibleWhen) {
        for (const [key, rule] of Object.entries(visibleWhen)) {
          if (Object.hasOwn(operation.parameters, key)) continue;
          const el = $(key);
          if (el) {
            const visible = Boolean(rule(syncCtx));
            if (el.hidden !== !visible) el.hidden = !visible;
          }
        }
      }
    }
    onSync?.(syncCtx);
    exampleControl.setDisabled(busy);
    for (const key of Object.keys(operation.parameters)) $(key).disabled = busy;
    const runBtn = $("runButton");
    const validatingCompanions = $("inputSection")?.dataset?.companionValidationPending === "1";
    const runCheck = canRun ? canRun(syncCtx) : true;
    const runReady = runCheck === true;
    const runReason = typeof runCheck === "string" ? runCheck : null;
    runBtn.disabled = busy || imports.size > 0 || missing.length > 0 || validatingCompanions || undoRestoring || !runReady;
    if (missing.length) {
      runBtn.title = "Choose " + missing[0];
    } else if (runReason) {
      runBtn.title = runReason;
    } else {
      runBtn.removeAttribute("title");
    }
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
    loadError = true;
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
      for (const [role, group] of Object.entries(next)) {
        validate(role, group);
        next[role] = applyInitialOrder(role, group);
      }
      invalidate();
      loadError = false;
      inputs = next;
      inputsTrustedForUndo = true;
      undoParamsSnapshot = null;
      beforeExample ??= Object.fromEntries(Object.keys(operation.parameters).map((key) => [key, $(key).value]));
      setParameters(example.automation?.parameters);
      if (companions && !companions.verifySamePrimary) {
        for (const role of allRoles) reportInputFiles(role, next[role] ?? []);
      }
      activeParamsSnapshot = captureParamSnapshot();
      sync();
      void showInputPreview();
    },
  });
  const managedCompanions = Boolean(companions && !companions.verifySamePrimary);
  for (const [role, spec] of Object.entries(operation.inputs)) {
    const scan = spec.type === "neuro:volume";
    const defaultKind =
      spec.type === "neuro:table"
        ? role === "tables"
          ? "dataset"
          : "metadata"
        : spec.type === "neuro:transform"
        ? "protocol"
        : spec.type === "neuro:displacement-field"
        ? "dataset"
        : "image";
    const cfg = roleConfig[role] ?? {};
    const kind = cfg.kind ?? defaultKind;
    const field = createFileField({
      id: role + "Input",
      label: spec.description,
      multiple: kind === "image" || spec.maximum > 1,
      text: scan
        ? "NIfTI / DICOM"
        : spec.formats.map((format) => (format === "nifti" ? "NIfTI" : format.toUpperCase())).join(" / "),
      kind,
      ...(cfg.accept ? { accept: cfg.accept } : {}),
    });
    fields[role] = field;
    let revision = 0;
    let undo = false;
    let previousSettings;
    const keys = scanParameters[role] ?? [];
    if (keys.length || managedCompanions) {
      field.addEventListener("nd-replace", (event) => {
        undo = Boolean(event.detail?.undo);
      });
    }
    if (managedCompanions && primaryRoles.includes(role)) {
      field.addEventListener(
        "drop",
        () => {
          slotDropPending = true;
        },
        true
      );
    }
    if (managedCompanions) {
      field.addEventListener(
        "change",
        (event) => {
          if (event.target !== field.input || event.isTrusted) return;
          if ((field.input.files?.length ?? 0) === 0 && inputs[role]?.length) {
            void setFiles(Promise.resolve([]), { fromAutoClear: true });
          }
        },
        true
      );
    }
    async function setFiles(pending, { fromClear = false, fromAutoClear = false } = {}) {
      const isUndoEvent = undo || undoRestoring;
      // A guard can clear a companion after the new primary has already
      // changed their shared settings. Snapshot the pair before either read.
      const restore = undo ? (beforePairDrop?.filter(({ param }) => keys.includes(param)) ?? previousSettings) : null;
      const pair = pairedParameters && keys.length && !undo
        ? Array.from(new Set(Object.values(scanParameters).flat()), (param) => ({ param, value: $(param).value }))
        : null;
      undo = false;
      const own = ++revision;
      const current = generation;
      imports.get(role)?.abort();
      imports.delete(role);
      exampleControl.cancel();

      if (managedCompanions && !fromClear && !fromAutoClear && !isUndoEvent) {
        if (!batchPending) {
          batchPending = true;
          batchTouchedRoles = new Set();
          batchPrevInputs = Object.fromEntries(allRoles.map((r) => [r, [...(inputs[r] ?? [])]]));
          batchPrevParams = activeParamsSnapshot ? { ...activeParamsSnapshot } : captureParamSnapshot();
          queueMicrotask(() => {
            const touched = batchTouchedRoles;
            const prevInputs = batchPrevInputs;
            const prevParams = batchPrevParams;
            const wasSlotDrop = slotDropPending;
            batchTouchedRoles = new Set();
            batchPrevInputs = {};
            batchPrevParams = null;
            slotDropPending = false;
            batchPending = false;

            const replacedPrimaryRole = primaryRoles.find((r) => prevInputs[r]?.length > 0 && touched.has(r));
            if (replacedPrimaryRole) {
              const prevPrimaryFiles = prevInputs[replacedPrimaryRole] ?? [];
              const trusted = inputsTrustedForUndo && prevPrimaryFiles.length > 0;
              undoParamsSnapshot = trusted && prevParams ? prevParams : null;
              beforeExample = undefined;
              applyParamResets();
              const shouldOfferSlotUndo =
                companions.offerUndoOnPrimaryReplace || (companions.offerUndoOnSlotDrop && wasSlotDrop);
              if (trusted && shouldOfferSlotUndo && !document.querySelector(".nd-status-undo")) {
                fields[replacedPrimaryRole]?.input?.dispatchEvent(
                  new CustomEvent("nd-slot-drop", {
                    bubbles: true,
                    detail: { previousFiles: prevPrimaryFiles },
                  })
                );
              } else if (!trusted) {
                document.querySelector(".nd-status-undo")?.remove();
              }
              for (const other of allRoles) {
                if (!touched.has(other) && prevInputs[other]?.length > 0) {
                  delete inputs[other];
                  userOrdered.delete(other);
                  orderWarnings.delete(other);
                  reportInputFiles(other, [], { restoreWithUndo: trusted });
                }
              }
              sync();
            }
          });
        }
        batchTouchedRoles.add(role);
      }

      if (undoRestoring) undoPendingCount += 1;
      try {
        let files = await pending;
        if (own !== revision || current !== generation || controller) return;
        if (pair && files.length) beforePairDrop = pair;
        invalidate();
        // A personal upload or clearing a required input must never inherit a sample's files or acquisition timings.
        // Apps can also allow replacing a companion while keeping the example scan.
        const { requiredRoles } = activeInputRules();
        const isClearingOptional = files.length === 0 && spec.minimum === 0 && !requiredRoles?.has(role);
        const replacing = Boolean(inputs[role]?.length);
        if (replacing && keys.length) {
          previousSettings = keys.map((param) => ({ param, value: $(param).value }));
        }
        if (beforeExample && !isClearingOptional && !effectiveCompanionRoles.includes(role)) {
          if (!managedCompanions || !companions.resetParametersOnPrimaryChange) {
            setParameters(beforeExample);
          }
          beforeExample = undefined;
          inputs = {};
          for (const keys of Object.values(scanParameters)) {
            for (const key of keys) $(key).value = operation.parameters[key].default ?? "";
          }
        } else if (replacing || !files.length) {
          for (const key of keys) $(key).value = operation.parameters[key].default ?? "";
        }
        delete inputs[role];
        let scanInfo = null;
        if (scan && files.length) {
          const conversion = new AbortController();
          imports.set(role, conversion);
          sync();
          progress.begin("Reading " + spec.description);
          scanInfo = await readScan(role, spec, files, conversion.signal);
          files = scanInfo.files;
          if (own !== revision || current !== generation || conversion.signal.aborted) return;
          imports.delete(role);
        }
        validate(role, files);
        if (files.length) {
          inputs[role] = applyInitialOrder(role, files);
          if (managedCompanions) {
            inputsTrustedForUndo = true;
            reportInputFiles(role, files);
          }
        } else {
          userOrdered.delete(role);
          orderWarnings.delete(role);
        }
        const paired = pairedPrefills(role, scanInfo);
        const updates = restore ?? [...(scanInfo?.prefills ?? []), ...paired];
        for (const { param, value } of updates) $(param).value = value;
        if (scanInfo?.note) {
          log.log(scanInfo.note);
        }
        loadError = false;
        if (beforeExample && !Object.keys(inputs).length) {
          if (!managedCompanions || !companions.resetParametersOnPrimaryChange) {
            setParameters(beforeExample);
          }
          beforeExample = undefined;
        }
        if (!imports.size) {
          const loadedLabel = scanInfo?.count
            ? "Loaded " + files[0].name + " (" + scanInfo.count + " " + scanInfo.label + ")"
            : files.length
            ? "Loaded " + files[0].name
            : Object.keys(inputs).length
            ? "Ready"
            : "Drag and drop files";
          progress.reset(loadedLabel);
        }
      } catch (error) {
        if (own === revision && current === generation) failure(error);
      } finally {
        if (own === revision) imports.delete(role);
        if (undoRestoring) {
          undoPendingCount = Math.max(0, undoPendingCount - 1);
          if (undoPendingCount === 0) {
            queueMicrotask(() => {
              if (undoRestoring && undoPendingCount === 0) {
                if (pendingUndoSnap) {
                  applyParamSnapshot(pendingUndoSnap);
                  pendingUndoSnap = null;
                }
                undoRestoring = false;
                activeParamsSnapshot = captureParamSnapshot();
                sync();
              }
            });
          }
        }
        if (beforeExample && !Object.keys(inputs).length && !imports.size) {
          if (!managedCompanions || !companions.resetParametersOnPrimaryChange) {
            setParameters(beforeExample);
          }
          beforeExample = undefined;
        }
        activeParamsSnapshot = captureParamSnapshot();
        sync();
        if (own === revision && current === generation && !imports.size && !controller) {
          void showInputPreview();
        }
      }
    }
    field.onFiles(setFiles);
    $(role + "Slot").append(field);
    const clear = $(role + "Clear");
    if (clear) {
      clear.onclick = () => {
        if (managedCompanions) {
          reportInputFiles(role, [], { cancelPending: true });
          if (primaryRoles.includes(role)) {
            beforeExample = undefined;
            withdrawUndo();
            applyParamResets();
            if (companions.clearCompanionsOnPrimaryClear) {
              for (const other of allRoles) {
                if (!primaryRoles.includes(other) && inputs[other]?.length) {
                  delete inputs[other];
                  userOrdered.delete(other);
                  orderWarnings.delete(other);
                  reportInputFiles(other, [], { cancelPending: true });
                }
              }
            }
          }
        }
        void setFiles(Promise.resolve([]), { fromClear: true });
      };
    }
  }
  $("exampleControl").append(exampleControl);
  let pendingUndoSnap = null;
  if (companions?.verifySamePrimary) {
    const guardRoles = allRoles.map((role) => ({
      role,
      label: companions.roleLabels?.[role] ?? role,
      isPrimary: primaryRoles.includes(role),
      input: fields[role]?.input,
      field: fields[role],
      filesInfo: $(role + "Files"),
      clearBtn: $(role + "Clear"),
    }));
    companionGuard = bindPrimaryCompanionGuard({
      roles: guardRoles,
      inputSection: $("inputSection"),
      exampleSelector: exampleControl,
      isExampleLoading: () => exampleControl.getAttribute("data-example-state") === "loading",
      log,
      getStatusEl: () => $("statusText"),
      clearCompanionsOnPrimaryClear: Boolean(companions.clearCompanionsOnPrimaryClear),
      syncUndoEmptyChange: Boolean(companions.syncUndoEmptyChange),
      onBeforePrimaryReplace: ({ primary, prevPrimaryFiles, wasSlotDrop }) => {
        if (undoParamIds.length) {
          undoParamsSnapshot = activeParamsSnapshot ? { ...activeParamsSnapshot } : captureParamSnapshot();
        }
        if (companions.offerUndoOnSlotDrop && wasSlotDrop && !document.querySelector(".nd-status-undo") && prevPrimaryFiles.length) {
          primary.input?.dispatchEvent(
            new CustomEvent("nd-slot-drop", {
              bubbles: true,
              detail: { previousFiles: prevPrimaryFiles },
            })
          );
        }
        companions.onBeforePrimaryReplace?.({ primary, prevPrimaryFiles, wasSlotDrop });
      },
      onPrimaryClear: () => {
        undoParamsSnapshot = null;
        companions.onPrimaryClear?.();
      },
      onPrimaryLoaded: companions.onPrimaryLoaded ?? null,
      onAfterUpdate: (info) => {
        sync();
        activeParamsSnapshot = captureParamSnapshot();
        companions.onAfterUpdate?.(info);
      },
    });
  }
  if (undoParamIds.length) {
    $("status")?.addEventListener(
      "click",
      (event) => {
        if (!event.target?.closest?.(".nd-status-undo") || !undoParamsSnapshot) return;
        if (controller) return;
        const snap = undoParamsSnapshot;
        undoParamsSnapshot = null;
        if (companions?.verifySamePrimary) {
          setTimeout(() => {
            applyParamSnapshot(snap);
            activeParamsSnapshot = captureParamSnapshot();
            sync();
          }, 0);
          return;
        }
        pendingUndoSnap = snap;
        undoPendingCount = 0;
        undoRestoring = true;
        applyParamSnapshot(snap);
        sync();
        setTimeout(() => {
          if (undoRestoring && undoPendingCount === 0) {
            if (pendingUndoSnap) {
              applyParamSnapshot(pendingUndoSnap);
              pendingUndoSnap = null;
            }
            undoRestoring = false;
            activeParamsSnapshot = captureParamSnapshot();
            sync();
          }
        }, 0);
      },
      true
    );
  }
  $("inputSection")?.addEventListener("nd-companion-validation-settled", () => sync());
  const onTaskParamUpdate = () => {
    invalidate();
    if (!loadError || Object.keys(inputs).length) {
      progress.reset("Settings changed");
    }
    activeParamsSnapshot = captureParamSnapshot();
    sync();
    void showInputPreview({ allowTable: false });
  };
  $("taskSection").addEventListener("input", onTaskParamUpdate);
  $("taskSection").addEventListener("change", () => {
    activeParamsSnapshot = captureParamSnapshot();
    sync();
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
    if (controller || runStarting || undoRestoring) throw new Error("An analysis is in progress.");
    request.signal?.throwIfAborted();
    withdrawUndo();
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
      inputs = {};
      beforeExample = undefined;
      inputsTrustedForUndo = false;
      setParameters(request.parameters);
    }
    loadError = false;
    if (request.inputs || wasResult) invalidate();
    else clearResults();
    controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    sync();
    if (wasResult && !request.inputs && Object.keys(inputs).length) void showInputPreview();
    progress.begin("Analysing…");
    try {
      if (request.inputs) {
        // Automation already converted DICOM. Reuse the picker's stacking and metadata
        // handling before handing a single 4D scan to the worker.
        for (const [role, group] of Object.entries(request.inputs)) {
          if (!group.length) continue;
          const spec = operation.inputs[role];
          const split = group.length > 1 && spec.formats?.includes("dicom") && /\b4D\b/i.test(spec.description);
          if (spec.type === "neuro:volume" && (split || sidecarParameters || pairedParameters)) {
            const sidecars = request.inputDetails?.[role]?.sidecars ?? [];
            const scan = await prepareScan(role, spec, [...group, ...sidecars]);
            signal.throwIfAborted();
            inputs[role] = scan.files;
            for (const { param, value } of [...scan.prefills, ...pairedPrefills(role, scan)]) {
              if (!$(param).value || request.parameters[param] === operation.parameters[param].default) {
                $(param).value = value;
              }
            }
            if (scan.note) log.log(scan.note);
          } else {
            inputs[role] = applyInitialOrder(role, group);
          }
        }
        sync();
      }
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
      const meta = userOrdered.size ? { userOrderedRoles: [...userOrdered] } : {};
      const result = await compute(makeWorker, runInputs, runParameters, signal, meta);
      signal.throwIfAborted();
      output = result;
      results.render(Object.fromEntries(Object.entries(result.results).map(([role, item]) => [role, withTableHandoff(item)])));
      const actions = typeof resultTransfers === "function"
        ? (resultTransfers({ inputs: runInputs, output: result, parameters: runParameters }) ?? [])
        : Array.isArray(resultTransfers)
        ? resultTransfers
        : [];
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
    companionGuard?.dispose?.();
  });
  registerAppAutomation({
    app: app.id,
    convertDicom: readImageFiles,
    operations: { analyze: run },
  });
  activeParamsSnapshot = captureParamSnapshot();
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
