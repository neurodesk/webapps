// Study De-identify: read a study, plan its new names, then convert, deface, scrub and save it.
// The interface is assembled from the shared workspace vocabulary; the pipeline is
// @neurodesk/study-deidentify, driven here with the browser tools in browser-tools.js.
//
// Privacy invariants this file keeps (see AGENTS.md):
// - Original identifiers live in memory only: the study index, the naming CSV and the ledger.
// - The status bar and the technical log name a series by its new path or its row number.
// - The naming key is a direct download. It never enters the result list, the output or automation.
// - A failed series is explained by the pipeline's closed reason code, never by a thrown message.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
  showFieldError,
  clearFieldError,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { decodeNiftiBuffer, sameNiftiGrid } from "@neurodesk/webapp-components/file-io/nifti";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { METHODS } from "@neurodesk/deface";
import { parseDicomHeader } from "@neurodesk/mri2vid/readers/dicom.js";
import {
  buildPlan,
  buildPrivateNamingKeyCsv,
  createFolderSink,
  createLedger,
  createZipSink,
  defaultPolicy,
  filesToEntries,
  indexStudy,
  parseDelimited,
  readMapping,
  runStudy,
  studyCsv,
  templateCsv,
} from "@neurodesk/study-deidentify";
import {
  ACTION_CONTROLS,
  APP,
  ARCHIVE_NAME,
  CONTROL_DEFAULTS,
  DESTINATION_HINTS,
  METHOD_DESCRIPTIONS,
  PRESET_HINTS,
  REPORT_FILES,
  controlsToPolicy,
  failureReason,
  planRows,
  policyToControls,
  resolveMethods,
  rowMatchesFilter,
  runBlockers,
  skipLabel,
  studyForPlan,
  summaryLine,
  undefacedCount,
  unusedRows,
} from "./config.js";
import { createStudyTable } from "./table.js";
import { createQcViewer, IMAGE_VIEWS } from "./qc-viewer.js";
import { createBrowserTools } from "./browser-tools.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const EMPTY_TEXT = $("emptyState").textContent;
const STALE_NOTE = "Settings changed — previous output stays downloadable until you run again";
const cancelled = () => new DOMException("Cancelled", "AbortError");

// 1. Shell: shared app bar, sidebar, viewer and status regions.
const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "De-identify, deface and rename MRI, CT and PET studies",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// 2. Viewer chrome: the Study table is the first tab, the image views check saved series.
const qc = createQcViewer({ canvas: $("gl1"), emptyState: $("emptyState"), onError: fail });
const toolbar = createViewerToolbar({
  views: [
    { id: "study", label: "Study", active: true },
    { id: "multiplanar", label: "3-Plane" },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
  ],
  contrast: qc.nv,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
toolbar.addEventListener("nd-view-change", ({ detail }) => setView(detail.value));
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

// 3. Information dialog: About and Privacy open from the shared app bar; Cite comes from the registry.
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// 4. State. Everything that holds an original identifier is in these variables and nowhere else.
let sourceFiles = [];
let study = null;
let ledger = null;
let mapping = null;
let plan = null;
let planFailure = "";
let outcome = null;
// The plan changed after the last run: its output stays in the Output section, the table shows the new plan.
let stale = false;
let policyError = "";
let folder = null;
let busy = null;
let studyLoad = null;
let pendingMapping = null;
let pendingImage = null;
let mappingSeq = 0;
let mappingLoads = 0;
let viewSeq = 0;
let runNumbers = new Map();
let replacingImage = false;
let replacingMapping = false;
let qcOriginalAbort = null;
let view = "study";
// The image view "View" opens: the last one the user chose.
let imageView = "multiplanar";
const overrides = new Map();
// The series in progress and the rows finished so far, until the run's outcome replaces them.
const live = new Map();
const partial = new Map();

// Text that did not originate here (a thrown error, a tool's message) loses every known identifier first.
const safe = (text) => (ledger ? ledger.redactor()(String(text)) : String(text));

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

/** What became of a folder output whose run did not finish. It names the new folder only. */
function folderNote(sink) {
  const cleanup = sink?.kind === "folder" ? sink.cleanup : null;
  if (!cleanup) return "";
  if (cleanup.cleaned) return "partial output folder removed.";
  if (cleanup.uncertain) return `partial files may remain in ${cleanup.folderName}.`;
  const count = cleanup.savedCount;
  if (!count) return `the empty folder ${cleanup.folderName} remains.`;
  return `${count} file${count === 1 ? "" : "s"} remain${count === 1 ? "s" : ""} in ${cleanup.folderName}.`;
}

function fail(error) {
  const note = error?.outputNote ?? "";
  if (error?.name === "AbortError") return status(note ? `Cancelled — ${note}` : "Cancelled");
  const message = safe(error?.message ?? error);
  status(note ? `${message} ${note[0].toUpperCase()}${note.slice(1)}` : message, true);
}

const tools = createBrowserTools({
  assetBase: new URL(`${import.meta.env.BASE_URL}mindgrab/`, window.location.href).href,
  onStage: (item, stage) => stage && busy && setStage(item, stage),
  report: (message) => log.log(safe(message), "error"),
});

const table = createStudyTable({
  body: $("studyRows"),
  onInclude: (id, include) => choose(id, { include }),
  onDeface: (id, deface) => choose(id, { deface }),
  onView: (id, path) => void viewSeries(id, path).catch(fail),
});

const results = createResultList({
  element: $("resultList"),
  onDownload: (_stage, result) => downloadFile(result.file),
});

// 5. Settings.
function planOptions() {
  const unmatched = $("unmatched").value;
  return {
    layout: $("layout").value,
    unmatched,
    unmapped: unmatched,
    defaultMethod: $("method").value,
    method: $("method").value,
    defaceAnatOnly: $("defaceAnatOnly").checked,
    skipDerived: $("skipDerived").checked,
    includeNonAnat: $("includeNonAnat").checked,
    descriptionNames: $("descriptionNames").checked,
    datasetName: $("datasetName").value.trim(),
    allowPatientIdAsCode: $("allowPatientIdAsCode").checked,
    // Only this checkbox (or the automation parameter) allows a face to stay: never a CSV row or a method.
    allowUndefaced: $("allowUndefaced").checked,
  };
}

function controlValues() {
  return Object.fromEntries(Object.values(ACTION_CONTROLS).map((id) => {
    const control = $(id);
    return [id, control.type === "checkbox" ? control.checked : control.value];
  }));
}

/**
 * The validated scrub policy, or `null` with the reason shown beside the field that caused it.
 * The field sits in a collapsed section, so the section opens and the reason joins the plan message.
 */
function currentPolicy() {
  clearFieldError($("keepExtra"));
  try {
    const policy = defaultPolicy(controlsToPolicy($("preset").value, controlValues(), {
      scrubExtra: $("scrubExtra").value,
      keepExtra: $("keepExtra").value,
    }));
    policyError = "";
    return policy;
  } catch (error) {
    if (!policyError) $("scrubSettings").open = true;
    policyError = error.message;
    showFieldError($("keepExtra"), error.message, { focus: false });
    return null;
  }
}

function applyPreset(preset) {
  $("preset").value = preset;
  $("presetHint").textContent = PRESET_HINTS[preset];
  if (preset === "selective") return;
  const values = policyToControls(defaultPolicy(preset).actions);
  for (const [id, value] of Object.entries(values)) {
    const control = $(id);
    if (control.type === "checkbox") control.checked = value;
    else control.value = value;
  }
  $("scrubExtra").value = "";
  $("keepExtra").value = "";
}

function updateDestination() {
  const supported = typeof window.showDirectoryPicker === "function";
  const option = $("destination").querySelector('option[value="folder"]');
  option.disabled = !supported;
  if (!supported) $("destination").value = "zip";
  const kind = $("destination").value;
  $("destinationHint").textContent = supported || kind === "folder" ? DESTINATION_HINTS[kind] : DESTINATION_HINTS.unsupported;
  $("folderButton").hidden = kind !== "folder";
  $("folderInfo").hidden = kind !== "folder" || !folder;
  $("folderInfo").textContent = folder ? `Output folder: ${folder.name}` : "";
}

// 6. Plan and table.
function rows() {
  if (!plan) return [];
  // A stale outcome belongs to an earlier plan, so its rows do not describe this one.
  const results = stale ? new Map() : outcome?.results ?? partial;
  return planRows(plan, { results, live, method: $("method").value });
}

/** Every reason the run cannot start, for the message above the table and the run itself. */
function blockers() {
  currentPolicy();
  const reasons = runBlockers(plan, {
    method: $("method").value,
    allowUndefaced: $("allowUndefaced").checked,
    policyError,
  });
  return plan ? reasons : [planFailure, ...reasons].filter(Boolean);
}

function render() {
  const all = rows();
  const filter = $("rowFilter").value;
  table.render(all.filter((row) => rowMatchesFilter(row, filter)), {
    hideOriginals: $("hideOriginals").checked,
    busy: Boolean(busy),
  });
  const summary = study ? summaryLine(study, all, stale ? null : outcome?.report) : "";
  $("studySummary").textContent = stale && summary ? `${summary} · ${STALE_NOTE}` : summary;
  const reasons = blockers();
  $("planMessage").hidden = !reasons.length;
  $("planMessage").textContent = reasons.length ? `Resolve before the run: ${reasons.join(" ")}` : "";
  const warnings = (plan?.warnings ?? []).map(safe);
  $("planWarnings").hidden = !warnings.length;
  $("planWarnings").textContent = warnings.join(" ");
  updateControls(reasons);
}

function updateControls(reasons = blockers()) {
  const idle = !busy;
  const mappingReady = mappingLoads === 0 && !pendingMapping;
  const ready = Boolean(plan) && !reasons.length && plan.items.some((item) => item.include);
  const destination = $("destination").value !== "folder" || Boolean(folder);
  $("runButton").disabled = !idle || !mappingReady || !ready || !destination;
  $("clearButton").disabled = !idle || !study;
  $("studyCsvButton").disabled = !idle || !plan;
  $("imageInput").disabled = !idle;
  $("mappingInput").disabled = !idle;
  $("unmatched").disabled = !idle || !mapping;
  // A setting changed mid-run would replace the plan the run is saving, so both sections wait.
  for (const id of ["namesSection", "taskSection"]) $(id).querySelector(".nd-section-content").inert = !idle;
  exampleControl.setDisabled(!idle);
  results.inert = !idle;
  qc.setBusy(!idle);
}

function clearOutcome() {
  viewSeq++;
  qcOriginalAbort?.abort(cancelled());
  qcOriginalAbort = null;
  outcome = null;
  stale = false;
  live.clear();
  partial.clear();
  results.render();
  $("keyButton").hidden = true;
  $("outputSection").open = false;
  $("location").textContent = "";
  void qc.clear().catch(() => {});
}

/**
 * Rebuild the plan after any change that can alter a name, an inclusion or a method. A finished
 * run's archive, reports and naming key stay in the Output section until the next run or Clear study:
 * a rerun under the Clinical preset makes new pseudonyms, so the key could not be made again.
 */
// A plan is rebuilt on every setting change: show each of its warnings once.
const warned = new Set();
function warn(warning) {
  const text = safe(warning);
  if (warned.has(text)) return;
  warned.add(text);
  log.log(text, "warning");
}

function replan() {
  viewSeq++;
  const becameStale = Boolean(outcome) && !stale;
  if (outcome) stale = true;
  plan = null;
  planFailure = "";
  if (study) {
    // Rebuild the ledger from the current study before adding the current mapping so removed
    // or replaced CSV rows never remain in the ledger.
    ledger = createLedger(study.ledgerSeeds ?? []);
    const options = planOptions();
    try {
      plan = buildPlan(studyForPlan(study, options, overrides), mapping, {
        ...options,
        overrides: Object.fromEntries(overrides),
        ledger,
      });
    } catch (error) {
      planFailure = safe(error.message);
    }
  }
  for (const warning of plan?.warnings ?? []) warn(warning);
  if (mapping) {
    const count = mapping.rows.length;
    const unused = plan ? unusedRows(plan, mapping) : [];
    $("mappingInfo").textContent = `${count} naming row${count === 1 ? "" : "s"}${unused.length ? ` · ${unused.length} without a match` : ""}`;
  }
  // The checkbox that allows an undefaced export sits in a collapsed section: show it when it is needed.
  if (plan && !$("allowUndefaced").checked && undefacedCount(plan, $("method").value)) $("advancedSettings").open = true;
  render();
  if (becameStale) status(STALE_NOTE);
}

function choose(id, choice) {
  if (busy) return;
  overrides.set(id, { ...overrides.get(id), ...choice });
  replan();
}

function setStage(item, stage) {
  live.set(item.id, `${stage}…`);
  const number = runNumbers.get(item.id);
  const series = number ? `Series ${number}` : "Series";
  if (stage === "Defacing" && METHODS[item.deface]?.hellinger) {
    progress.setIndeterminate(`${series} · Hellinger · allow 20 min or more per scan`);
  } else {
    progress.setText(`${series} · ${stage.toLowerCase()}`);
  }
  render();
}

function setView(id) {
  view = id;
  if (IMAGE_VIEWS.includes(id)) imageView = id;
  const showTable = id === "study";
  $("studyReport").hidden = !study || !showTable;
  $("gl1").hidden = showTable;
  toolbar.contrast?.setAvailable(!showTable && Boolean(outcome));
  if (showTable) {
    viewSeq++;
    qcOriginalAbort?.abort(cancelled());
    qcOriginalAbort = null;
    qc.leave();
  } else {
    qc.setView(id);
  }
}

// 7. Tasks: one at a time, each cancellable from the status bar.
function begin(signal, text) {
  if (busy) throw new Error("Wait for the current task to finish, or cancel it, then retry.");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  controller.release = () => signal?.removeEventListener("abort", abort);
  busy = controller;
  progress.begin(text);
  updateControls();
  return controller;
}

function finish(controller) {
  controller.release();
  if (busy === controller) busy = null;
  progress.stopTimer();
  progress.setCancellable(false);
  render();
}

function dropStudy({ keepOutcome = false } = {}) {
  viewSeq++;
  sourceFiles = [];
  study = null;
  warned.clear();
  ledger = null;
  plan = null;
  planFailure = "";
  overrides.clear();
  if (!keepOutcome) clearOutcome();
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  $("dropZone").classList.remove("has-files");
  $("emptyState").textContent = EMPTY_TEXT;
  $("studyReport").hidden = true;
  $("gl1").hidden = view === "study";
  toolbar.contrast?.setAvailable(false);
}

function loadStudy(filesPromise, signal, { keepOutcome = false } = {}) {
  let controller;
  try {
    controller = begin(signal, "Reading study…");
  } catch (error) {
    return Promise.reject(error);
  }
  const task = (async () => {
    try {
      const files = Array.from(await filesPromise);
      controller.signal.throwIfAborted();
      if (!files.length) throw new Error("No files to read.");
      if (files.every((file) => /\.zip$/i.test(file.name))) throw new Error("Unzip the archive and drop the folder.");
      const next = await indexStudy(filesToEntries(files), {
        parseDicomHeader,
        groupBy: $("groupBy").value,
        signal: controller.signal,
        onProgress: ({ done, total }) => progress.setProgress(done / total, `Reading study · ${done} of ${total} files`),
      });
      controller.signal.throwIfAborted();
      if (!next.series.length) throw new Error("No DICOM or NIfTI series found in these files.");
      dropStudy({ keepOutcome });
      sourceFiles = files;
      study = next;
      ledger = createLedger(next.ledgerSeeds ?? []);
      const counts = `${next.participants.length} participant${next.participants.length === 1 ? "" : "s"} · ${next.series.length} series`;
      $("fileInfo").textContent = `${counts} · ${files.length} file${files.length === 1 ? "" : "s"}`;
      $("fileInfo").hidden = false;
      $("dropZone").classList.add("has-files");
      $("emptyState").textContent = "Choose View in the Study table to check a saved series.";
      toolbar.setActive("study");
      setView("study");
      replan();
      const skipped = new Map();
      for (const { reason } of next.skipped ?? []) skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
      for (const [reason, count] of skipped) log.log(`Skipped ${count} file${count === 1 ? "" : "s"}: ${skipLabel(reason)}`, "info");
      for (const warning of next.warnings ?? []) warn(warning);
      progress.end(`Study read · ${counts}`);
      status(`Study read · ${counts}`);
      $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
    } catch (error) {
      progress.end(error.name === "AbortError" ? "Cancelled" : "Could not read the study", { success: false });
      throw error;
    } finally {
      finish(controller);
      if (studyLoad === task) studyLoad = null;
    }
  })();
  studyLoad = task;
  return task;
}

function clearMapping() {
  mappingSeq++;
  pendingMapping = null;
  mapping = null;
  warned.clear();
  $("mappingInfo").hidden = true;
  $("mappingInfo").textContent = "";
  $("mappingZone").classList.remove("has-files");
  $("clearMappingButton").hidden = true;
  $("unmatched").value = "auto";
}

function commitMapping(next, file) {
  mapping = next;
  $("mappingInfo").hidden = false;
  $("mappingInfo").textContent = `${next.rows.length} naming row${next.rows.length === 1 ? "" : "s"}`;
  $("mappingZone").classList.add("has-files");
  $("clearMappingButton").hidden = false;
  $("unmatched").value = "stop";
  replan();
  for (const warning of next.warnings ?? []) warn(warning);
  const unused = plan ? unusedRows(plan, mapping) : [];
  if (unused.length) log.log(`Naming CSV rows without a matching series: ${unused.join(", ")}`, "warning");
  status(`Naming CSV read · ${next.rows.length} row${next.rows.length === 1 ? "" : "s"}`);
  $("mappingInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [file] } }));
}

async function loadMapping(file, expectedSeq = ++mappingSeq, { signal, assertCurrent } = {}) {
  if (busy) throw new Error("Wait for the current task to finish, or cancel it, then retry.");
  signal?.throwIfAborted();
  assertCurrent?.();
  const seq = expectedSeq;
  mappingLoads++;
  updateControls();
  let next;
  try {
    try {
      const raw = await file.arrayBuffer();
      signal?.throwIfAborted();
      assertCurrent?.();
      next = readMapping(parseDelimited(new Uint8Array(raw)));
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      if (seq !== mappingSeq) return;
      throw new Error(`Naming CSV: ${error.message}`, { cause: error });
    }
    if (seq !== mappingSeq) return;
    signal?.throwIfAborted();
    assertCurrent?.();
    if (!next.rows.length) throw new Error("Naming CSV: no rows below the header.");
    // If a study drop started while this CSV was being read, apply it once indexing finishes.
    if (studyLoad) {
      const token = { seq };
      pendingMapping = token;
      studyLoad.then(() => {
        if (pendingMapping !== token || seq !== mappingSeq || busy) return;
        pendingMapping = null;
        commitMapping(next, file);
      }, () => {
        if (pendingMapping === token) pendingMapping = null;
        updateControls();
      });
      return;
    }
    if (busy) return;
    commitMapping(next, file);
  } finally {
    mappingLoads = Math.max(0, mappingLoads - 1);
    updateControls();
  }
}

async function run({ signal, destination = $("destination").value, report = () => {} } = {}) {
  if (!plan) throw new Error("Load a study before the run.");
  if (mappingLoads > 0 || pendingMapping) throw new Error("Wait for the naming CSV to finish loading, then retry.");
  const reasons = blockers();
  if (reasons.length) throw new Error(`Resolve before the run: ${reasons[0]}`);
  const policy = currentPolicy();
  const method = $("method").value;
  const { allowUndefaced, allowPatientIdAsCode } = planOptions();
  const runPlan = resolveMethods(plan, method);
  const included = runPlan.items.filter((item) => item.include);
  if (!included.length) throw new Error("No series is included.");
  if (destination === "folder" && !folder) throw new Error("Choose an output folder before the run.");
  mappingSeq++;
  pendingMapping = null;
  pendingImage = null;
  exampleControl.cancel();
  runNumbers = new Map(runPlan.items.map((item, index) => [item.id, index + 1]));
  const controller = begin(signal, "Starting…");
  // Starting a run is the user's word that the previous output can go.
  clearOutcome();
  render();
  let sink = null;
  try {
    sink = destination === "folder"
      ? await createFolderSink(folder, { signal: controller.signal })
      : createZipSink();
    const result = await runStudy({
      plan: runPlan,
      policy,
      sink,
      ledger,
      tools,
      convert: tools.convert,
      deface: tools.deface,
      method,
      allowUndefaced,
      allowPatientIdAsCode,
      appVersion: APP.version,
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        for (const item of included.slice(0, done)) live.set(item.id, "Processed");
        const text = done < total ? `Series ${done + 1} of ${total}` : "Writing the report…";
        progress.setProgress(total ? done / total : 0, text);
        report({ message: text, value: total ? done / total : 0 });
        render();
      },
      onResult: (row) => {
        partial.set(row.id, row);
        if (row.status !== "completed") {
          // Never write an unverified output path or source token to the log; use row number and closed reason code.
          log.log(`Series ${runNumbers.get(row.id)} was not saved: ${failureReason(row)}.`, "warning");
        }
        render();
      },
    });
    // The sink has closed and the export is committed; disable cancellation before reading previews.
    progress.setCancellable(false);
    // Log verified review notices only after study-wide final verification succeeded.
    for (const row of result.results ?? []) {
      if (row.status === "completed" && row.reviewRequired) {
        const kept = row.keptFreeTextTokens?.length ? ` Kept sequence words: ${row.keptFreeTextTokens.join(", ")}.` : "";
        log.log(`Series ${runNumbers.get(row.id)} needs review before sharing.${kept}${row.defaced ? "" : " It was saved without defacing."}`, "warning");
      }
    }
    const output = result.output;
    const archive = result.archiveFile
      ?? (output instanceof Blob ? new File([output], ARCHIVE_NAME, { type: "application/zip" }) : null);
    const reports = [];
    if (!archive) {
      for (const name of REPORT_FILES) {
        try {
          const type = name.endsWith(".json") ? "application/json" : "text/tab-separated-values";
          reports.push(new File([await sink.read(name)], name, { type }));
        } catch {
          log.log(`Saved ${name} in ${sink.name ?? "the output folder"}, but could not preview it.`, "warning");
        }
      }
    }
    outcome = {
      plan: runPlan,
      sink,
      report: result.report,
      results: new Map((result.results ?? []).map((row) => [row.id, row])),
      key: result.namingKeyCsv ?? buildPrivateNamingKeyCsv(runPlan, result.results),
      archive,
    };
    live.clear();
    results.render(archive
      ? { archive: { description: "De-identified study", file: archive, viewable: false } }
      : Object.fromEntries(reports.map((file) => [file.name.endsWith(".json") ? "report" : "reportTable", {
        description: file.name.endsWith(".json") ? "Report (JSON)" : "Report (table)",
        file,
        viewable: false,
      }])));
    $("outputSection").open = true;
    $("keyButton").hidden = false;
    const { completed } = result.report;
    const failed = result.report.failed + (result.report.blocked ?? 0);
    const where = archive ? "" : ` in ${sink.name ?? "the output folder"}`;
    const text = `${completed ? "Study saved" : "No series was saved"} · ${completed} series${where}${failed ? ` · ${failed} not saved` : ""}`;
    progress.end(text, { success: completed > 0 });
    status(text, !completed);
    if (failed) log.log("A series that is not saved is left out of the output. The Status column and the lines above give each reason.", "warning");
    return { archive, report: result.report, method, preset: policy.preset, warningCount: runPlan.warnings?.length ?? 0 };
  } catch (error) {
    live.clear();
    partial.clear();
    // runStudy has already asked the sink to remove what it wrote; say what became of a folder.
    const note = folderNote(sink);
    if (note) error.outputNote = note;
    const stopped = error.name === "AbortError" ? "Cancelled" : "The run stopped";
    progress.end(note ? `${stopped} — ${note}` : stopped, { success: false });
    throw error;
  } finally {
    tools.dispose();
    finish(controller);
  }
}

async function sameImageGrid(aBytes, bFile) {
  try {
    const [aRaw, bRaw] = await Promise.all([
      decodeNiftiBuffer(aBytes),
      decodeNiftiBuffer(await bFile.arrayBuffer()),
    ]);
    return sameNiftiGrid(aRaw, bRaw);
  } catch {
    return false;
  }
}

async function viewSeries(id, targetPath = "") {
  if (stale) return;
  const seq = ++viewSeq;
  qcOriginalAbort?.abort(cancelled());
  qcOriginalAbort = null;
  const current = outcome;
  const row = current?.results.get(id);
  const item = current?.plan.items.find((candidate) => candidate.id === id);
  const images = row?.outputs?.filter((output) => output.endsWith(".nii.gz")) ?? [];
  const path = targetPath && images.includes(targetPath) ? targetPath : images[0];
  if (!path || !item) return;
  const bytes = await current.sink.read(path);
  if (seq !== viewSeq || stale || outcome !== current) return;
  if (!IMAGE_VIEWS.includes(view)) {
    toolbar.setActive(imageView);
    setView(imageView);
  }
  const token = await qc.show(new File([bytes], path.split("/").at(-1)));
  if (seq !== viewSeq || stale || outcome !== current || !qc.isCurrent(token)) return;
  $("location").textContent = path;
  log.log(`Showing ${path}`, "info");
  const shown = planRows(current.plan, { results: current.results }).find((candidate) => candidate.id === id);
  if (!shown?.comparable) return;
  // The unprocessed image is converted again on demand and only the last one is held.
  const originalAbort = new AbortController();
  qcOriginalAbort = originalAbort;
  try {
    const original = await tools.original(item, originalAbort.signal, path);
    if (!original || seq !== viewSeq || stale || outcome !== current || !qc.isCurrent(token) || !IMAGE_VIEWS.includes(view)) return;
    if (await sameImageGrid(bytes, original) && seq === viewSeq && !stale && outcome === current && qc.isCurrent(token) && IMAGE_VIEWS.includes(view)) {
      qc.setOriginal(original);
    }
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  } finally {
    if (qcOriginalAbort === originalAbort) qcOriginalAbort = null;
  }
}

// 8. Events.
$("cancelButton").onclick = () => {
  mappingSeq++;
  pendingMapping = null;
  pendingImage = null;
  exampleControl.cancel();
  busy?.abort(cancelled());
};
$("imageInput").addEventListener("nd-replace", () => {
  replacingImage = true;
});
$("mappingInput").addEventListener("nd-replace", () => {
  replacingMapping = true;
});
$("imageInput").addEventListener("change", (event) => {
  const replacing = replacingImage;
  replacingImage = false;
  const files = Array.from(event.target.files);
  event.target.value = "";
  const apply = () => {
    if (!files.length) {
      if (replacing && !busy) {
        pendingMapping = null;
        dropStudy();
        replan();
        progress.reset("Drag and drop files");
      }
      return;
    }
    exampleControl.cancel();
    void loadStudy(Promise.resolve(files)).catch(fail);
  };
  if (studyLoad) {
    const token = { files, replacing };
    pendingImage = token;
    if (replacing) busy?.abort(cancelled());
    const resume = () => {
      if (pendingImage !== token || busy) return;
      pendingImage = null;
      apply();
    };
    studyLoad.then(resume, resume);
    return;
  }
  apply();
});
$("mappingInput").addEventListener("change", (event) => {
  const replacing = replacingMapping;
  replacingMapping = false;
  const [file] = event.target.files;
  event.target.value = "";
  const seq = ++mappingSeq;
  const apply = () => {
    if (seq !== mappingSeq) return undefined;
    if (busy) {
      fail(new Error("Wait for the current task to finish, or cancel it, then retry."));
      return undefined;
    }
    if (file) return loadMapping(file, seq).catch(fail);
    if (replacing) {
      clearMapping();
      replan();
    }
    return undefined;
  };
  if (studyLoad) {
    const token = { file, replacing, seq };
    pendingMapping = token;
    updateControls();
    studyLoad.then(() => {
      if (pendingMapping !== token || seq !== mappingSeq || busy) return;
      pendingMapping = null;
      updateControls();
      void apply();
    }, () => {
      if (pendingMapping === token) pendingMapping = null;
      updateControls();
    });
    return;
  }
  void apply();
});
$("clearButton").addEventListener("click", () => {
  mappingSeq++;
  pendingMapping = null;
  pendingImage = null;
  exampleControl.cancel();
  automation.reset();
  dropStudy();
  replan();
  progress.reset("Drag and drop files");
  $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
});
$("clearMappingButton").addEventListener("click", () => {
  clearMapping();
  replan();
  $("mappingInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
});
$("templateButton").addEventListener("click", () => {
  downloadFile(new File([templateCsv()], "naming-template.csv", { type: "text/csv" }));
});
// The study CSV holds original identifiers: a direct download, never a result row.
$("studyCsvButton").addEventListener("click", () => {
  if (study && plan) downloadFile(new File([studyCsv(study, plan)], "study-private.csv", { type: "text/csv" }));
});
$("keyButton").addEventListener("click", () => {
  if (outcome?.key) downloadFile(new File([outcome.key], "naming-key-private.csv", { type: "text/csv" }));
});

$("preset").addEventListener("change", () => {
  applyPreset($("preset").value);
  replan();
});
for (const id of [...Object.values(ACTION_CONTROLS), "scrubExtra", "keepExtra"]) {
  $(id).addEventListener("change", () => {
    $("preset").value = "selective";
    $("presetHint").textContent = PRESET_HINTS.selective;
    replan();
  });
}
$("method").addEventListener("change", () => {
  $("methodDescription").textContent = METHOD_DESCRIPTIONS[$("method").value];
  replan();
});
for (const id of ["unmatched", "layout", "defaceAnatOnly", "skipDerived", "includeNonAnat", "descriptionNames", "allowPatientIdAsCode", "allowUndefaced", "datasetName"]) {
  $(id).addEventListener("change", replan);
}
// Grouping changes which files belong to one participant, so the study is read again.
// It is a setting like the others: a finished run's output stays until the next run.
$("groupBy").addEventListener("change", () => {
  if (sourceFiles.length) void loadStudy(Promise.resolve(sourceFiles), undefined, { keepOutcome: true }).catch(fail);
});
$("rowFilter").addEventListener("change", render);
$("hideOriginals").addEventListener("change", render);

$("destination").addEventListener("change", () => {
  updateDestination();
  updateControls();
});
// The picker needs the click's user activation, so it opens here and never inside the run.
$("folderButton").addEventListener("click", async () => {
  try {
    folder = await window.showDirectoryPicker({ mode: "readwrite", id: "study-deidentify-output" });
    status("Output folder chosen");
  } catch (error) {
    // "Folder" stays selected: the run waits for a folder, or for the user to choose the ZIP archive.
    if (!folder) {
      status(error.name === "AbortError"
        ? "No folder chosen. Choose an output folder, or set Save to ZIP archive."
        : "This folder cannot be used. Choose another folder, or set Save to ZIP archive.", error.name !== "AbortError");
    }
  }
  updateDestination();
  updateControls();
});
$("runButton").addEventListener("click", async () => {
  try {
    if ($("destination").value === "folder" && folder?.requestPermission
      && await folder.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("The browser did not allow writing to the output folder.");
    }
    await run();
  } catch (error) {
    fail(error);
  }
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    if (busy) throw new Error("Wait for the current task to finish, or cancel it, then retry.");
    const preMappingSeq = mappingSeq;
    const files = await fetchFiles();
    assertCurrent();
    if (busy) throw new Error("Wait for the current task to finish, or cancel it, then retry.");
    const mappingNames = new Set(example.files.filter(f => f.role === "mapping").map(f => f.name));
    const studyFiles = files.filter(f => !mappingNames.has(f.name));
    const mappingFile = files.find(f => mappingNames.has(f.name));
    await loadStudy(Promise.resolve(studyFiles), signal);
    assertCurrent();
    if (mappingFile) {
      const seq = ++mappingSeq;
      try {
        await loadMapping(mappingFile, seq, { signal, assertCurrent });
      } catch (error) {
        if (seq === mappingSeq) {
          clearMapping();
          replan();
        }
        throw error;
      }
      assertCurrent();
    } else if (preMappingSeq === mappingSeq) {
      clearMapping();
      replan();
    }
  },
});
$("exampleControl").append(exampleControl);

// 9. Automation: the whole study to one ZIP archive. The folder sink and the naming key are interactive only.
/** Every sidebar control and row choice back to its documented default, without replanning. */
function resetControls() {
  for (const [id, value] of Object.entries(CONTROL_DEFAULTS)) {
    const control = $(id);
    if (control.type === "checkbox") control.checked = value;
    else control.value = value;
  }
  applyPreset(CONTROL_DEFAULTS.preset);
  $("methodDescription").textContent = METHOD_DESCRIPTIONS[CONTROL_DEFAULTS.method];
  overrides.clear();
}

function setControl(id, value) {
  if (value === undefined) return;
  const control = $(id);
  if (control.type === "checkbox") control.checked = value === true || value === "true";
  else control.value = value;
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

const automation = registerAppAutomation({
  app: APP.id,
  operations: {
    [APP.operation]: async ({ inputs, parameters = {}, signal, progress: report }) => {
      if (busy) throw new Error("Wait for the current task to finish, or cancel it, then retry.");
      // A run never inherits what an earlier run or the user left in the page.
      clearMapping();
      resetControls();
      setControl("preset", parameters.preset);
      for (const [action, id] of Object.entries(ACTION_CONTROLS)) {
        setControl(id, parameters[`action${action[0].toUpperCase()}${action.slice(1)}`]);
      }
      setControl("method", parameters.method);
      setControl("layout", parameters.layout);
      setControl("allowUndefaced", parameters.allowUndefaced);
      await loadStudy(Promise.resolve(inputs.study), signal);
      signal?.throwIfAborted();
      if (inputs.mapping?.length) await loadMapping(inputs.mapping[0]);
      signal?.throwIfAborted();
      setControl("unmatched", parameters.unmatched);
      const result = await run({ signal, destination: "zip", report });
      if (!result.archive || !result.report.completed) throw new Error("No series was saved.");
      return {
        artifacts: [{ role: "archive", file: result.archive }],
        provenance: {
          method: result.method,
          preset: result.preset,
          layout: $("layout").value,
          seriesSaved: result.report.completed,
          seriesNotSaved: result.report.failed + (result.report.blocked ?? 0),
          warningCount: result.warningCount,
        },
      };
    },
  },
});

window.addEventListener("pagehide", () => {
  mappingSeq++;
  viewSeq++;
  pendingMapping = null;
  pendingImage = null;
  qcOriginalAbort?.abort(cancelled());
  qcOriginalAbort = null;
  exampleControl.destroy();
  busy?.abort(cancelled());
  automation.reset();
  tools.dispose();
  dropStudy();
  mapping = null;
  warned.clear();
});

applyPreset($("preset").value);
$("methodDescription").textContent = METHOD_DESCRIPTIONS[$("method").value];
toolbar.contrast?.setAvailable(false);
updateDestination();
render();

export default Object.freeze({ workspace, toolbar, log, info, results });
