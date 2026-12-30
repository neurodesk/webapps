// ReproIn DICOM → BIDS: dcm2niix (WASM worker) then the reproin-rs post-pass, all on-device.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVueGPU, { MULTIPLANAR_TYPE, SLICE_TYPE } from "@niivue/niivue";
import { convertToBids, zip } from "@niivue/reproin";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  APP,
  DATASET,
  anonymizeBidsTree,
  conversionOptions,
  createAnonymizedLogRedactor,
  formatConversionError,
  hasBidsSubject,
  resultRows,
  selectInitialPreviewRow,
} from "./config.js";
import { summarizeDicomFiles } from "./dicom-summary.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "ReproIn",
  subtitle: "ReproIn DICOM to BIDS, on-device",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const nv = new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] });
// Attached on the first View, so the empty canvas shows only the drop hint until then.
let attached;
let layout = "multiplanar";
const viewer = () => (attached ??= nv.attachTo("gl1").then(() => {
  nv.multiplanarType = MULTIPLANAR_TYPE.GRID;
  nv.sliceType = layouts[layout];
}));
const layouts = { multiplanar: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL };
const toolbar = createViewerToolbar({
  contrast: nv,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [["multiplanar", "3-Plane"], ["axial", "Axial"], ["coronal", "Coronal"], ["sagittal", "Sagittal"]].map(([id, label], index) => ({
    id,
    label,
    active: index === 0,
    onClick: () => {
      layout = id;
      if (attached) nv.sliceType = layouts[id];
      toolbar.setActive(id);
    },
  })),
});
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open("About ReproIn", $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

let dicom = [];
let running = null;
let inputGeneration = 0;
let viewToken = 0;
let viewerLoads = Promise.resolve();

function queueViewerLoad(task) {
  const run = viewerLoads.then(task);
  viewerLoads = run.catch(() => {});
  return run;
}

function clearViewer() {
  const token = ++viewToken;
  const generation = inputGeneration;
  $("gl1").hidden = true;
  return queueViewerLoad(async () => {
    if (token !== viewToken || generation !== inputGeneration || !attached) return;
    await attached;
    if (token !== viewToken || generation !== inputGeneration) return;
    await nv.removeAllVolumes();
  });
}

function viewResult(stage, result) {
  const token = ++viewToken;
  const generation = inputGeneration;
  return queueViewerLoad(async () => {
    if (token !== viewToken || generation !== inputGeneration) return;
    $("sessionSummary").hidden = true;
    $("emptyState").hidden = true;
    $("gl1").hidden = false;
    try {
      await viewer();
      if (token !== viewToken || generation !== inputGeneration) return;
      await nv.loadVolumes([{ url: result.file, name: result.file.name }]);
      if (token !== viewToken || generation !== inputGeneration) return;
      nv.resizeListener?.();
      $("location").textContent = result.path;
      results.setActive(stage);
    } catch (error) {
      if (token === viewToken && generation === inputGeneration && !nv.volumes?.length) {
        $("gl1").hidden = true;
        if (dicom.length) $("sessionSummary").hidden = false;
        else $("emptyState").hidden = false;
      }
      throw error;
    }
  });
}

const results = createResultList({
  element: $("resultList"),
  onView: viewResult,
  onDownload: (_path, result) => downloadFile(result.file),
});

function renderSessionSummary(summary) {
  const seriesCount = summary.series.filter((entry) => entry.dicom).length;
  $("sessionLead").textContent = seriesCount > 0
    ? `${summary.dicomFiles} DICOM file${summary.dicomFiles === 1 ? "" : "s"} · ${seriesCount} series ready for BIDS conversion`
    : `${summary.totalFiles} file${summary.totalFiles === 1 ? "" : "s"} loaded for BIDS conversion`;
  $("sessionNote").textContent = summary.unparsedFiles > 0 && seriesCount > 0
    ? `${summary.unparsedFiles} non-DICOM or headerless file${summary.unparsedFiles === 1 ? "" : "s"} also selected. Click Convert to BIDS to create the BIDS dataset.`
    : "Click Convert to BIDS to create the BIDS dataset and preview converted NIfTI scans.";
  const rows = summary.series.map((entry) => {
    const tr = document.createElement("tr");
    const cells = [
      entry.seriesNumber === null ? "—" : String(entry.seriesNumber),
      entry.description,
      entry.modality,
      entry.rows && entry.cols ? `${entry.cols} × ${entry.rows}` : "—",
      String(entry.count),
    ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    return tr;
  });
  $("sessionRows").replaceChildren(...rows);
  $("location").textContent = seriesCount > 0
    ? `${seriesCount} DICOM series · ${summary.totalFiles} files · click Convert to BIDS`
    : `${summary.totalFiles} file${summary.totalFiles === 1 ? "" : "s"} loaded · click Convert to BIDS`;
}

function setInputs(files) {
  const generation = ++inputGeneration;
  dicom = files;
  $("dicomInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
  running?.abort();
  results.setActive(null);
  results.render();
  void clearViewer().catch(() => {});
  $("outputSection").open = false;
  $("fileInfo").hidden = !files.length;
  $("fileInfo").textContent = `${files.length} DICOM file${files.length === 1 ? "" : "s"}`;
  $("dropZone").classList.toggle("has-files", files.length > 0);
  $("runButton").disabled = !files.length;
  progress.reset();
  if (!files.length) {
    $("sessionSummary").hidden = true;
    $("sessionRows").replaceChildren();
    $("emptyState").hidden = false;
    $("location").textContent = "";
    status("Drag and drop files");
    return;
  }
  $("emptyState").hidden = true;
  $("sessionSummary").hidden = false;
  $("sessionLead").textContent = `Inspecting ${files.length} file${files.length === 1 ? "" : "s"}…`;
  $("sessionNote").textContent = "Click Convert to BIDS to create the BIDS dataset and preview converted NIfTI scans.";
  $("sessionRows").replaceChildren();
  $("location").textContent = `${files.length} file${files.length === 1 ? "" : "s"} loaded`;
  status(`${files.length} files ready`);
  void summarizeDicomFiles(files).then((summary) => {
    if (generation !== inputGeneration || $("sessionSummary").hidden) return;
    renderSessionSummary(summary);
  }).catch(() => {});
}

function setBusy(busy) {
  for (const id of ["dicomInput", "runButton", "subject", "session", "anonymize", "shiftDates", "keepDerivatives"]) $(id).disabled = busy;
  exampleControl.setDisabled(busy);
  if (!busy) $("runButton").disabled = !dicom.length;
}

function formOptions() {
  return conversionOptions({
    subject: $("subject").value,
    session: $("session").value,
    anonymize: $("anonymize").checked,
    shiftDates: $("shiftDates").checked,
    keepDerivatives: $("keepDerivatives").checked,
  });
}

async function convertSession(files, options, signal) {
  if (!files.length) throw new Error("Choose a DICOM session first.");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  setBusy(true);
  results.render();
  progress.begin("Converting DICOM…");
  log.log(`dcm2niix ${files.length} files: ${JSON.stringify(options)}`);
  const bufferedDcm2niixLogs = [];
  const inputNames = files.map((file) => file.name);
  const fallbackRedactLog = createAnonymizedLogRedactor({ inputNames });
  try {
    // Run dcm2niix with -ba o (anonymize: false) so -f %H and the reproin-rs post-pass keep
    // the BIDS sub-/ses- hierarchy, then anonymize paths, sidecars, TSVs and logs afterwards.
    const out = await convertToBids(files, {
      ...options,
      anonymize: false,
      signal: controller.signal,
      onLog: (line) => {
        if (options.anonymize) bufferedDcm2niixLogs.push(line);
        else log.log(line);
      },
      onProgress: (fraction) => progress.setProgress(fraction, "Applying BIDS post-pass…"),
    });
    let outputFiles = out.files;
    let unreadableSidecars = [];
    let shortIdWarnings = [];
    let redactLine = (line) => line;
    if (options.anonymize) {
      const anonymized = await anonymizeBidsTree(out.files, {
        subject: options.subject,
        session: options.session,
        inputNames,
      });
      outputFiles = anonymized.files;
      unreadableSidecars = anonymized.unreadableSidecars;
      shortIdWarnings = anonymized.shortIdWarnings;
      redactLine = anonymized.redactLogLine;
      for (const line of bufferedDcm2niixLogs) log.log(redactLine(line));
      bufferedDcm2niixLogs.length = 0;
    }
    for (const line of out.log ?? []) log.log(redactLine(line));
    for (const failure of out.failures ?? []) log.log(redactLine(JSON.stringify(failure)), "warning");
    if (out.fatal) throw new Error(`Post-pass failed: ${redactLine(typeof out.fatal === "string" ? out.fatal : JSON.stringify(out.fatal))}`);
    if (options.anonymize) {
      log.log("Anonymized BIDS labels, sidecars, NIfTI headers, tables and logs. Study folder names come from Study Description and are kept; check them before sharing.");
    }
    if (shortIdWarnings.length) {
      log.log(
        `Warning: short patient ID (< 4 characters) was not auto-stripped from free-text BIDS entities; check these files before sharing: ${shortIdWarnings.join(", ")}`,
        "warning",
      );
    }
    for (const badPath of unreadableSidecars) {
      log.log(`Warning: sidecar ${badPath} could not be parsed and was cleared.`, "warning");
    }
    const archive = await zip(outputFiles, `${DATASET}/`);
    controller.signal.throwIfAborted();
    const dataset = new File([archive], `${DATASET}.zip`, { type: "application/zip" });
    const rows = resultRows(outputFiles, dataset);
    results.render(rows);
    $("outputSection").open = true;
    const warnParts = [];
    if (out.failures?.length) warnParts.push(`${out.failures.length} series failed, see console`);
    if (unreadableSidecars.length) {
      warnParts.push(`${unreadableSidecars.length} unreadable sidecar${unreadableSidecars.length === 1 ? "" : "s"} cleared`);
    }
    if (shortIdWarnings.length) {
      warnParts.push(`${shortIdWarnings.length} file${shortIdWarnings.length === 1 ? "" : "s"} need short-ID check`);
    }
    const warn = warnParts.length ? ` · ${warnParts.join(" · ")}` : "";
    const hasSubject = hasBidsSubject(outputFiles);
    if (!hasSubject) {
      log.log("Warning: no BIDS sub-* folder was created (outputs placed under Unknown/). Enter Subject/Session or use ReproIn names.", "warning");
    }
    const doneMessage = hasSubject
      ? `BIDS dataset ready: ${outputFiles.size} files${warn}`
      : `Converted ${outputFiles.size} files · warning: no BIDS sub-* folder created${warn}`;
    progress.end(doneMessage);
    log.log(`${doneMessage}, ${out.ops.length} operations`, hasSubject && !unreadableSidecars.length && !shortIdWarnings.length ? "info" : "warning");
    const firstStage = selectInitialPreviewRow(rows);
    if (firstStage && !controller.signal.aborted) {
      try {
        await viewResult(firstStage, rows[firstStage]);
      } catch (previewError) {
        log.log(`Automatic preview unavailable: ${previewError.message}`, "warning");
      }
    }
    return { dataset, files: outputFiles };
  } catch (error) {
    if (options.anonymize && bufferedDcm2niixLogs.length) {
      for (const line of bufferedDcm2niixLogs) log.log(fallbackRedactLog(line));
      bufferedDcm2niixLogs.length = 0;
    }
    const cancelled = controller.signal.aborted;
    const message = cancelled ? "Conversion cancelled" : formatConversionError(error);
    progress.end(message, { success: false });
    if (!cancelled) {
      $("statusText").classList.add("error");
      log.log(options.anonymize ? fallbackRedactLog(message) : message, "error");
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    running = null;
    setBusy(false);
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  running?.abort();
};
$("dicomInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  exampleControl.cancel();
  if (files.length) setInputs(files);
});
bindFileDrop($("dropZone"), async (files) => {
  exampleControl.cancel();
  setInputs(Array.from(await files));
});
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent }) => {
    const files = await fetchFiles();
    assertCurrent();
    setInputs(files);
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  for (const id of ["subject", "session"]) {
    if (!$(id).checkValidity()) {
      $("optionsSection").open = true;
      $(id).reportValidity();
      return;
    }
  }
  convertSession(dicom, formOptions()).catch(() => {});
});

registerAppAutomation({
  app: APP.id,
  operations: {
    "convert-to-bids": async ({ inputs, parameters, signal }) => {
      const { dataset } = await convertSession(inputs.dicom, conversionOptions(parameters), signal);
      return {
        artifacts: [{ role: "dataset", file: dataset }],
        provenance: { method: "dcm2niix -f %H + reproin-rs post-pass", options: conversionOptions(parameters) },
      };
    },
  },
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  running?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
