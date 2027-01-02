import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./nomis.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  clearFieldError,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { APP } from "./config.ts";
import { serializeDelimitedReport, serializeJsonReport } from "./nomis-engine.ts";
import { isRelevantNomisFile, type NamedFileBytes } from "./parsers.ts";
import { renderNomisReport, type ReportFilterState, type ReportTab } from "./report.ts";
import type { AtlasChoice, ComputeOptions, ModelVersion, NomisRunResult, SexCode } from "./types.ts";
import examples from "../examples.json";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const DEFAULT_EMPTY_TEXT =
  "Drop FreeSurfer 6.0 stats, a subject folder or ZIP, a CSV/TSV table, or choose an example.";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "FreeSurfer 6.0 normative morphometry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const selectTab = (tab: ReportTab): void => {
  filterState.tab = tab;
  toolbar.setActive(tab);
  if (currentResult) updateView();
};

const toolbar = createViewerToolbar({
  views: [
    { id: "overview", label: "Overview", active: true, onClick: () => selectTab("overview") },
    { id: "outliers", label: "All measures", onClick: () => selectTab("outliers") },
    { id: "asymmetry", label: "Asymmetry", onClick: () => selectTab("asymmetry") },
    { id: "provenance", label: "Covariates & QC", onClick: () => selectTab("provenance") },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

interface ParsedSubjectSummary {
  id: string;
  sourceType: "freesurfer" | "table";
  covariates: {
    age: number | null;
    sex: SexCode | null;
    etiv: number | null;
    surfaceHoles: number | null;
    voxelSize: number | null;
  };
  cnrSource: string;
  detectedAtlases: AtlasChoice[];
  measureCount: number;
  filesLoaded: string[];
  warnings: string[];
}

let worker: Worker | null = null;
let workerNeedsHydration = false;
let requestCounter = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  worker.addEventListener("message", (event: MessageEvent) => {
    const msg = event.data;
    if (msg.type === "progress") {
      progress.setProgress(msg.progress, msg.message);
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.type === "error") waiter.reject(new Error(msg.error));
    else waiter.resolve(msg);
  });
  worker.addEventListener("error", (event) => {
    const err = new Error(event.message || "NOMIS worker error");
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  });
  return worker;
}

function resetWorker(reason = "Cancelled"): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  if (loadedSourceFiles.length > 0) {
    workerNeedsHydration = true;
  }
  const abortError = new DOMException(reason, "AbortError");
  for (const waiter of pending.values()) waiter.reject(abortError);
  pending.clear();
}

function callWorker<T>(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  transfer: Transferable[] = [],
): Promise<T> {
  signal?.throwIfAborted();
  const id = ++requestCounter;
  const w = ensureWorker();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      pending.delete(id);
      resetWorker("Operation cancelled");
      reject(new DOMException("Operation cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, {
      resolve: (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value as T);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    w.postMessage({ ...payload, id }, transfer);
  });
}

let loadedSourceFiles: File[] = [];
let loadedSubjects: ParsedSubjectSummary[] = [];
let currentResult: NomisRunResult | null = null;
let activeController: AbortController | null = null;
let voxelEditedByUser = false;

const filterState: ReportFilterState = {
  tab: "overview",
  subjectIndex: 0,
  atlasGroup: "all",
  metricType: "all",
  search: "",
  outliersOnly: false,
  sortBy: "absZ",
  stale: false,
};

function setStatus(message: string, isError = false): void {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", isError);
  log.log(message, isError ? "error" : "info");
}

function updateView(): void {
  const reportEl = $("report");
  const canvasEl = $("gl1");
  const emptyEl = $("emptyState");
  if (!currentResult) {
    reportEl.hidden = true;
    canvasEl.hidden = false;
    emptyEl.hidden = false;
    emptyEl.textContent =
      loadedSubjects.length > 0
        ? `Loaded ${loadedSubjects.length === 1 ? loadedSubjects[0].id : `${loadedSubjects.length} subjects`} · Click Compute Z-scores to generate the normative report.`
        : DEFAULT_EMPTY_TEXT;
    return;
  }
  emptyEl.hidden = true;
  canvasEl.hidden = true;
  reportEl.hidden = false;
  renderNomisReport(reportEl, currentResult, filterState, (patch) => {
    Object.assign(filterState, patch);
    updateView();
  });
  const subj = currentResult.subjects[filterState.subjectIndex] ?? currentResult.subjects[0];
  if (subj) {
    const staleTag = filterState.stale ? " · settings changed" : "";
    $("location").textContent =
      `${subj.id} · ${currentResult.atlas} (${currentResult.modelVersion}) · ${subj.summary.measureCount} measures · ${subj.summary.outlierCount} outliers${staleTag}`;
  }
}

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("nomis-results.zip", (err: unknown) =>
    setStatus(err instanceof Error ? err.message : String(err), true),
  ),
  onView: (stage: string) => {
    if (stage === "zscores_csv" || stage === "zscores_tsv") {
      selectTab("outliers");
    } else if (stage === "report_json") {
      selectTab("provenance");
    } else {
      updateView();
    }
  },
  onDownload: (_stage: string, entry: { file: File }) => downloadFile(entry.file),
});

function setBusy(busy: boolean): void {
  $<HTMLInputElement>("filesInput").disabled = busy;
  exampleControl.setDisabled(busy);
  $<HTMLButtonElement>("runButton").disabled = busy || loadedSubjects.length === 0;
}

function markResultsStale(): void {
  if (!currentResult || filterState.stale) return;
  filterState.stale = true;
  updateView();
}

function populateCovariateControls(subjects: ParsedSubjectSummary[]): void {
  const ageInput = $<HTMLInputElement>("ageInput");
  const sexInput = $<HTMLSelectElement>("sexInput");
  const etivInput = $<HTMLInputElement>("etivOverride");
  const shInput = $<HTMLInputElement>("surfaceHolesOverride");
  const voxelInput = $<HTMLInputElement>("voxelSize");
  const atlasSelect = $<HTMLSelectElement>("atlas");

  clearFieldError(ageInput);
  clearFieldError(voxelInput);
  clearFieldError(etivInput);
  clearFieldError(shInput);
  voxelEditedByUser = false;

  const detectedCohortAtlases = [...new Set(subjects.flatMap((s) => s.detectedAtlases))];
  if (
    detectedCohortAtlases.length > 0 &&
    !detectedCohortAtlases.includes(atlasSelect.value as AtlasChoice)
  ) {
    atlasSelect.value = detectedCohortAtlases[0];
  }

  if (subjects.length === 1) {
    const s = subjects[0];
    ageInput.disabled = false;
    sexInput.disabled = false;
    etivInput.disabled = false;
    shInput.disabled = false;
    ageInput.value = s.covariates.age != null ? String(s.covariates.age) : "";
    sexInput.value = s.covariates.sex ?? "";
    etivInput.value = "";
    etivInput.placeholder =
      s.covariates.etiv != null ? `${Math.round(s.covariates.etiv)} (from input)` : "Normative mean";
    shInput.value = "";
    shInput.placeholder =
      s.covariates.surfaceHoles != null
        ? `${Math.round(s.covariates.surfaceHoles)} (from input)`
        : "Normative mean";
    voxelInput.value = s.covariates.voxelSize != null ? String(s.covariates.voxelSize) : "1.0";
  } else {
    ageInput.value = "";
    ageInput.placeholder = "Per-subject (from input)";
    ageInput.disabled = true;
    sexInput.value = "";
    sexInput.disabled = true;
    etivInput.value = "";
    etivInput.placeholder = "Per-subject (from input)";
    etivInput.disabled = true;
    shInput.value = "";
    shInput.placeholder = "Per-subject (from input)";
    shInput.disabled = true;
    voxelInput.value = "1.0";
  }
}

async function toRelevantNamedBytes(
  files: File[],
  signal?: AbortSignal,
): Promise<{ named: NamedFileBytes[]; transfers: Transferable[]; skippedCount: number }> {
  const named: NamedFileBytes[] = [];
  const transfers: Transferable[] = [];
  let skippedCount = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const withPaths = file as File & {
      webkitRelativePath?: string;
      _webkitRelativePath?: string;
    };
    const rel = withPaths.webkitRelativePath || withPaths._webkitRelativePath || file.name;
    if (!isRelevantNomisFile(rel)) {
      skippedCount += 1;
      continue;
    }
    const buf = await file.arrayBuffer();
    signal?.throwIfAborted();
    named.push({
      name: file.name,
      relativePath: rel,
      bytes: new Uint8Array(buf),
    });
    transfers.push(buf);
  }
  return { named, transfers, skippedCount };
}

async function parseIntoWorker(files: File[], signal?: AbortSignal): Promise<{ subjects: ParsedSubjectSummary[]; skippedCount: number }> {
  const { named, transfers, skippedCount } = await toRelevantNamedBytes(files, signal);
  if (named.length === 0) {
    throw new Error(
      "No FreeSurfer stats, MGZ, ZIP, or CSV/TSV files were found in the selection.",
    );
  }
  const parsed = await callWorker<{ subjects: ParsedSubjectSummary[] }>(
    { type: "parse", files: named },
    signal,
    transfers,
  );
  workerNeedsHydration = false;
  return { subjects: parsed.subjects, skippedCount };
}

async function loadInputFiles(filesPromise: Promise<File[]>, signal?: AbortSignal): Promise<void> {
  if (activeController) {
    throw new Error("An operation is already running. Cancel or wait before loading new files.");
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  activeController = controller;
  setBusy(true);
  progress.begin("Loading FreeSurfer inputs…");
  progress.setCancellable(true);
  setStatus("Loading FreeSurfer inputs…");

  try {
    const files = await filesPromise;
    controller.signal.throwIfAborted();
    if (!files.length) {
      throw new Error("Choose at least one FreeSurfer stats, ZIP, or CSV/TSV file.");
    }

    const { subjects, skippedCount } = await parseIntoWorker(files, controller.signal);
    controller.signal.throwIfAborted();

    loadedSourceFiles = files;
    loadedSubjects = subjects;
    currentResult = null;
    filterState.stale = false;
    results.render();
    $<HTMLDetailsElement>("outputSection").open = false;
    populateCovariateControls(loadedSubjects);

    const totalMeasures = loadedSubjects.reduce((sum, s) => sum + s.measureCount, 0);
    const subjLabel =
      loadedSubjects.length === 1
        ? `${loadedSubjects[0].id} (${loadedSubjects[0].measureCount} raw measures · CNR: ${loadedSubjects[0].cnrSource})`
        : `${loadedSubjects.length} subjects (${totalMeasures} raw measures)`;

    $("fileInfo").hidden = false;
    $("fileInfo").textContent = subjLabel;
    $("dropZone").classList.add("has-files");
    $("location").textContent = `Loaded ${subjLabel}`;
    updateView();
    progress.reset();
    setStatus(`Loaded ${subjLabel}`);
    if (skippedCount > 0) {
      log.log(`Skipped ${skippedCount} non-NOMIS file(s) from folder selection.`, "info");
    }
    for (const s of loadedSubjects) {
      for (const w of s.warnings) log.log(w, "warning");
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    activeController = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function readComputeOptions(overrides?: Partial<ComputeOptions>): ComputeOptions {
  const atlas = (overrides?.atlas ?? $<HTMLSelectElement>("atlas").value) as AtlasChoice;
  const modelVersion = (overrides?.modelVersion ??
    $<HTMLSelectElement>("modelVersion").value) as ModelVersion;

  const thresholdInput = $<HTMLInputElement>("outlierThreshold");
  const threshold = overrides?.outlierThreshold ?? Number(thresholdInput.value);
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 5.0) {
    showFieldError(thresholdInput, "Enter an outlier |Z| threshold between 0.5 and 5.0.");
    throw new Error("Outlier threshold must be between 0.5 and 5.0.");
  }
  clearFieldError(thresholdInput);

  const ageInput = $<HTMLInputElement>("ageInput");
  const ageVal =
    overrides?.ageOverride !== undefined
      ? overrides.ageOverride
      : ageInput.value.trim()
        ? Number(ageInput.value)
        : null;
  if (ageVal !== null && (!Number.isFinite(ageVal) || ageVal < 1 || ageVal > 120)) {
    showFieldError(ageInput, "Enter a valid age in years (NOMIS reference range is 18–100).");
    throw new Error("Age must be a finite number.");
  }
  clearFieldError(ageInput);

  const sexRaw =
    overrides?.sexOverride !== undefined
      ? overrides.sexOverride
      : ($<HTMLSelectElement>("sexInput").value as SexCode | "");
  const sexVal: SexCode | null = sexRaw === "F" || sexRaw === "M" ? sexRaw : null;

  const etivInput = $<HTMLInputElement>("etivOverride");
  const etivRaw = etivInput.value.trim();
  const etivVal =
    overrides?.etivOverride !== undefined
      ? overrides.etivOverride
      : etivRaw
        ? Number(etivRaw)
        : null;
  if (etivVal !== null && (!Number.isFinite(etivVal) || etivVal <= 0 || etivVal > 5_000_000)) {
    showFieldError(etivInput, "eTIV must be a positive volume in mm³ (up to 5,000,000).");
    throw new Error("eTIV override must be a positive number.");
  }
  clearFieldError(etivInput);

  const shInput = $<HTMLInputElement>("surfaceHolesOverride");
  const shRaw = shInput.value.trim();
  const shVal =
    overrides?.surfaceHolesOverride !== undefined
      ? overrides.surfaceHolesOverride
      : shRaw
        ? Number(shRaw)
        : null;
  if (shVal !== null && (!Number.isFinite(shVal) || shVal < 1 || shVal > 10_000)) {
    showFieldError(shInput, "Surface holes must be at least 1 (up to 10,000).");
    throw new Error("Surface holes override must be at least 1.");
  }
  clearFieldError(shInput);

  const voxelInput = $<HTMLInputElement>("voxelSize");
  const voxelParsed = voxelInput.value.trim() ? Number(voxelInput.value) : null;
  if (voxelParsed !== null && (!Number.isFinite(voxelParsed) || voxelParsed <= 0 || voxelParsed > 100)) {
    showFieldError(voxelInput, "Voxel size must be a positive number in mm³ (0.01–100).");
    throw new Error("Voxel size must be positive.");
  }
  clearFieldError(voxelInput);

  const voxelSizeOverride =
    overrides?.voxelSizeOverride !== undefined
      ? overrides.voxelSizeOverride
      : voxelEditedByUser && loadedSubjects.length === 1
        ? voxelParsed
        : null;
  const voxelSizeFallback =
    overrides?.voxelSizeFallback !== undefined ? overrides.voxelSizeFallback : voxelParsed;

  return {
    atlas,
    modelVersion,
    outlierThreshold: threshold,
    ageOverride: ageVal,
    sexOverride: sexVal,
    etivOverride: etivVal,
    surfaceHolesOverride: shVal,
    voxelSizeOverride,
    voxelSizeFallback,
  };
}

async function computeZScores(
  overrides?: Partial<ComputeOptions>,
  signal?: AbortSignal,
): Promise<{
  artifacts: Array<{ role: string; file: File }>;
  provenance: Record<string, unknown>;
}> {
  if (loadedSubjects.length === 0) {
    throw new Error("Load FreeSurfer stats or a morphometry table first.");
  }
  if (activeController) {
    throw new Error("Another computation is already running.");
  }
  const options = readComputeOptions(overrides);

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  activeController = controller;
  setBusy(true);
  progress.begin("Computing NOMIS normative Z-scores…");
  progress.setCancellable(true);
  setStatus("Computing NOMIS normative Z-scores…");

  try {
    // Re-hydrate worker automatically if an earlier cancellation terminated it.
    if (workerNeedsHydration && loadedSourceFiles.length > 0) {
      await parseIntoWorker(loadedSourceFiles, controller.signal);
      controller.signal.throwIfAborted();
    }

    const response = await callWorker<{ result: NomisRunResult }>(
      { type: "compute", options },
      controller.signal,
    );
    controller.signal.throwIfAborted();
    currentResult = response.result;

    filterState.subjectIndex = 0;
    filterState.atlasGroup = "all";
    filterState.metricType = "all";
    filterState.search = "";
    filterState.outliersOnly = false;
    filterState.stale = false;
    filterState.tab = "overview";
    toolbar.setActive("overview");

    const baseName =
      currentResult.subjects.length === 1
        ? `nomis_${currentResult.subjects[0].id}_${currentResult.atlas.toLowerCase()}`
        : `nomis_cohort_${currentResult.atlas.toLowerCase()}`;

    const csvText = serializeDelimitedReport(currentResult, ",", { neutralizeFormulas: true });
    const tsvText = serializeDelimitedReport(currentResult, "\t", { neutralizeFormulas: true });
    const jsonText = serializeJsonReport(currentResult);

    const csvFile = new File([csvText], `${baseName}_zscores.csv`, { type: "text/csv" });
    const tsvFile = new File([tsvText], `${baseName}_zscores.tsv`, {
      type: "text/tab-separated-values",
    });
    const jsonFile = new File([jsonText], `${baseName}_report.json`, {
      type: "application/json",
    });

    const snapshotResult = currentResult;
    results.render({
      zscores_csv: {
        description: "Normative Z-scores (CSV)",
        file: csvFile,
        ...(results.canOpen("CSV")
          ? {
              get handoffFile() {
                return new File(
                  [serializeDelimitedReport(snapshotResult, ",", { neutralizeFormulas: false })],
                  csvFile.name,
                  { type: "text/csv" },
                );
              },
            }
          : {}),
      },
      zscores_tsv: {
        description: "Normative Z-scores (TSV)",
        file: tsvFile,
        handoffFile: null,
      },
      report_json: { description: "Full report & provenance (JSON)", file: jsonFile },
    });
    results.setActive("zscores_csv");
    $<HTMLDetailsElement>("outputSection").open = true;
    updateView();

    const totalMeasures = currentResult.subjects.reduce((s, r) => s + r.summary.measureCount, 0);
    const totalOutliers = currentResult.subjects.reduce((s, r) => s + r.summary.outlierCount, 0);
    progress.end("NOMIS Z-scores ready");
    setStatus(
      `Computed ${totalMeasures} normative Z-scores (${totalOutliers} outliers at |Z| ≥ ${currentResult.outlierThreshold})`,
    );
    for (const w of currentResult.warnings) log.log(w, "warning");
    for (const s of currentResult.subjects) {
      for (const w of s.warnings) log.log(w, "warning");
    }

    return {
      artifacts: [
        { role: "zscores_csv", file: csvFile },
        { role: "zscores_tsv", file: tsvFile },
        { role: "report_json", file: jsonFile },
      ],
      provenance: {
        method: "NOMIS",
        modelRevision: currentResult.modelRevision,
        atlas: currentResult.atlas,
        modelVersion: currentResult.modelVersion,
        subjectCount: currentResult.subjects.length,
        totalMeasures,
        totalOutliers,
      },
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    activeController = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function importUserFiles(filesPromise: Promise<File[]>): Promise<void> {
  exampleControl.cancel();
  return loadInputFiles(filesPromise).catch((error) => {
    setStatus(
      error?.name === "AbortError" ? "Loading cancelled" : error?.message || String(error),
      error?.name !== "AbortError",
    );
  });
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeController?.abort();
};

$<HTMLInputElement>("filesInput").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length) void importUserFiles(Promise.resolve(files));
});

// Track explicit user edits on voxelSize and mark results stale when any model control changes
$<HTMLInputElement>("voxelSize").addEventListener("input", () => {
  voxelEditedByUser = true;
  markResultsStale();
});
for (const id of [
  "atlas",
  "modelVersion",
  "ageInput",
  "sexInput",
  "outlierThreshold",
  "etivOverride",
  "surfaceHolesOverride",
]) {
  $(id).addEventListener("change", markResultsStale);
  $(id).addEventListener("input", markResultsStale);
}

bindFileDrop($("dropZone"), importUserFiles);

const exampleControl = createExampleSelector({
  examples,
  onStatus: setStatus,
  onLoad: async (
    _example: unknown,
    {
      fetchFiles,
      assertCurrent,
      signal,
    }: {
      fetchFiles: () => Promise<File[]>;
      assertCurrent: () => void;
      signal: AbortSignal;
    },
  ) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadInputFiles(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  if (loadedSubjects.length === 0 || activeController) return;
  void computeZScores().catch((error) => {
    setStatus(
      error?.name === "AbortError" ? "Computation cancelled" : error?.message || String(error),
      error?.name !== "AbortError",
    );
  });
});

registerAppAutomation({
  app: APP.id,
  operations: {
    "compute-zscores": async ({ inputs, parameters, signal }) => {
      const files = Array.isArray(inputs.files) ? inputs.files : [];
      await loadInputFiles(Promise.resolve(files), signal);
      const atlas =
        typeof parameters?.atlas === "string" ? (parameters.atlas as AtlasChoice) : undefined;
      const modelVersion =
        typeof parameters?.modelVersion === "string"
          ? (parameters.modelVersion as ModelVersion)
          : undefined;
      const age = typeof parameters?.age === "number" ? parameters.age : undefined;
      const sex =
        parameters?.sex === "F" || parameters?.sex === "M" ? (parameters.sex as SexCode) : undefined;
      const voxelSize = typeof parameters?.voxelSize === "number" ? parameters.voxelSize : undefined;
      const outlierThreshold =
        typeof parameters?.outlierThreshold === "number" ? parameters.outlierThreshold : undefined;

      // Only update atlas when explicitly supplied; otherwise preserve auto-detected atlas
      if (atlas) $<HTMLSelectElement>("atlas").value = atlas;
      if (modelVersion) $<HTMLSelectElement>("modelVersion").value = modelVersion;
      if (age != null) $<HTMLInputElement>("ageInput").value = String(age);
      if (sex) $<HTMLSelectElement>("sexInput").value = sex;
      if (outlierThreshold != null) {
        $<HTMLInputElement>("outlierThreshold").value = String(outlierThreshold);
      }

      // Apply automation voxelSize as a fallback ONLY (never overrides orig/001.mgz or CSV voxel size)
      return computeZScores(
        {
          atlas,
          modelVersion,
          ageOverride: age,
          sexOverride: sex,
          voxelSizeOverride: null,
          voxelSizeFallback: voxelSize ?? null,
          outlierThreshold,
        },
        signal,
      );
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  activeController?.abort();
  resetWorker("Page hidden");
});

export default Object.freeze({ workspace, toolbar, log, info, results });
