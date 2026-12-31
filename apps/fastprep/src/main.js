// fastprep webapp: load one BIDS subject (folder or example), run the pipeline in a worker, view the HTML report
// and download the derivatives. The interface is the shared workspace vocabulary; the science is in the worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { zipSync } from "fflate";
import { APP, datasetPaths, reportWithLinks } from "./config.js";
import {
  decodeNiftiPreview,
  formatBytes,
  formatDimensions,
  renderOrthogonalMosaic,
  selectPreviewScan,
  summarizeBidsDataset,
} from "./preview.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const base = new URL(import.meta.env.BASE_URL, location.href).href;

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.id,
  subtitle: "fMRI preprocessing in your browser",
  controlsContract: { privacy: "#privacyBtn" },
});
const toolbar = createViewerToolbar({
  views: [
    { id: "preview", label: "Dataset preview", active: true, onClick: () => showView("preview") },
    { id: "report", label: "Report", hidden: true, onClick: () => showView("report") },
  ],
  deferUntilImage: true,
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
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

let dataset = null; // [[relative path, File]]
let label = null; // the first subject's label, the one processed
let outputs = null; // [[relative path, Uint8Array]]
let active = null; // { worker, reject, cleanup } of the run in progress
let reportUrls = [];
let previewGeneration = 0;
let currentMosaic = null;
let currentScanPath = null;
let lastPreviewLocation = "";
const scanCells = new Map();
const decodedCache = new WeakMap();

function setPreviewLocation(text) {
  lastPreviewLocation = text;
  if (!$("previewSplit").hidden) {
    $("location").textContent = text;
  }
}

function viewTab(id) {
  return toolbar.viewTabs.querySelector(`[data-view="${id}"]`);
}

function showView(id) {
  toolbar.setActive(id);
  const frame = $("viewer").querySelector(".nd-viewer-canvas-wrapper iframe");
  const showingReport = id === "report" && Boolean(frame);
  if (frame) frame.hidden = !showingReport;
  $("previewSplit").hidden = showingReport || !dataset;
  if (showingReport) {
    $("location").textContent = `Report · sub-${label}`;
  } else {
    $("location").textContent = lastPreviewLocation;
    if (currentMosaic) paintMosaic(currentMosaic);
  }
}

function paintMosaic(mosaic) {
  const canvas = $("gl1");
  const ctx = canvas.getContext?.("2d");
  if (!ctx || !mosaic) return;
  const stage = $("previewStage");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = Math.max(stage.clientWidth || 720, 1);
  const cssH = Math.max(stage.clientHeight || 260, 1);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const offscreen = document.createElement("canvas");
  offscreen.width = mosaic.width;
  offscreen.height = mosaic.height;
  const offCtx = offscreen.getContext("2d");
  if (!offCtx) return;
  offCtx.putImageData(new ImageData(mosaic.rgba, mosaic.width, mosaic.height), 0, 0);

  const pad = Math.round(12 * dpr);
  const availW = Math.max(1, canvas.width - pad * 2);
  const availH = Math.max(1, canvas.height - pad * 2);
  const scale = Math.min(availW / mosaic.width, availH / mosaic.height);
  const drawW = Math.max(1, Math.round(mosaic.width * scale));
  const drawH = Math.max(1, Math.round(mosaic.height * scale));
  const dx = Math.round((canvas.width - drawW) / 2);
  const dy = Math.round((canvas.height - drawH) / 2);

  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(offscreen, dx, dy, drawW, drawH);

  // Subtle plane labels and radiological R/L markers inside each rendered slice panel.
  const panelCount = mosaic.planes.length;
  const panelW = drawW / panelCount;
  ctx.font = `${Math.round(11 * dpr)}px sans-serif`;
  ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
  ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
  ctx.shadowBlur = Math.round(2 * dpr);
  for (let i = 0; i < panelCount; i += 1) {
    const panelLeft = dx + Math.round(i * panelW);
    const panelRight = dx + Math.round((i + 1) * panelW);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(mosaic.planes[i], panelLeft + Math.round(8 * dpr), dy + Math.round(6 * dpr));
    const marker = mosaic.markers?.[i];
    if (marker) {
      const midY = dy + Math.round(drawH / 2);
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.fillText(marker.left, panelLeft + Math.round(6 * dpr), midY);
      ctx.textAlign = "right";
      ctx.fillText(marker.right, panelRight - Math.round(6 * dpr), midY);
    }
  }
  ctx.textAlign = "left";
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
}

if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => {
    if (currentMosaic && !$("previewSplit").hidden && !$("previewStage").hidden) {
      paintMosaic(currentMosaic);
    }
  }).observe($("previewStage"));
}

function clearCanvas() {
  currentMosaic = null;
  const canvas = $("gl1");
  const ctx = canvas.getContext?.("2d");
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function markActiveScanRow(path) {
  currentScanPath = path;
  for (const [scanPath, { row }] of scanCells) {
    if (scanPath === path) row.setAttribute("data-flag", "");
    else row.removeAttribute("data-flag");
  }
}

async function renderScanPreview(scan, generation) {
  if (!scan) {
    clearCanvas();
    $("previewStage").hidden = true;
    return;
  }
  markActiveScanRow(scan.path);
  let mosaic = decodedCache.get(scan.file);
  if (!mosaic) {
    clearCanvas();
    setPreviewLocation(`${scan.name} · loading preview…`);
  }
  try {
    if (!mosaic) {
      const buffer = await scan.file.arrayBuffer();
      if (generation !== previewGeneration || currentScanPath !== scan.path) return;
      const volume = decodeNiftiPreview(buffer);
      mosaic = renderOrthogonalMosaic(volume);
      decodedCache.set(scan.file, mosaic);
    }
    if (generation !== previewGeneration || currentScanPath !== scan.path) return;
    currentMosaic = mosaic;
    $("previewStage").hidden = false;
    $("gl1").hidden = false;
    if (!$("previewSplit").hidden) paintMosaic(mosaic);
    const dimsText = formatDimensions(mosaic.dims, mosaic.frames);
    const entry = scanCells.get(scan.path);
    if (entry) entry.details.textContent = `${dimsText} · ${formatBytes(scan.sizeBytes)}`;
    setPreviewLocation(`${scan.name} · ${dimsText}`);
  } catch {
    if (generation !== previewGeneration || currentScanPath !== scan.path) return;
    clearCanvas();
    $("previewStage").hidden = true;
    setPreviewLocation(`${scan.name} · ${formatBytes(scan.sizeBytes)} · click Run fastprep`);
  }
}

function renderDatasetSummary(summary, generation) {
  scanCells.clear();
  const leadSubject = summary.subject || summary.subjects.join(", ");
  const extraSubjects = summary.subject && summary.subjects.length > 1
    ? ` (1 of ${summary.subjects.length} subjects)`
    : "";
  const ancillary = summary.ancillaryCount
    ? ` + ${summary.ancillaryCount} metadata file${summary.ancillaryCount === 1 ? "" : "s"}`
    : "";
  $("datasetSummaryLead").textContent = `${leadSubject}${extraSubjects} · ${summary.scans.length} scan${summary.scans.length === 1 ? "" : "s"}${ancillary}`;
  const rows = summary.scans.map((scan) => {
    const tr = document.createElement("tr");
    const modTd = document.createElement("td");
    modTd.textContent = scan.modality;
    const nameTd = document.createElement("td");
    nameTd.textContent = scan.name;
    nameTd.setAttribute("role", "button");
    nameTd.tabIndex = 0;
    const activate = () => { void renderScanPreview(scan, generation); };
    nameTd.addEventListener("click", activate);
    nameTd.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
    const detailsTd = document.createElement("td");
    detailsTd.textContent = formatBytes(scan.sizeBytes);
    tr.append(modTd, nameTd, detailsTd);
    scanCells.set(scan.path, { row: tr, details: detailsTd });
    return tr;
  });
  $("datasetRows").replaceChildren(...rows);
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

const zipFile = () => new File([zipSync(Object.fromEntries(outputs.map(([p, b]) => [`fastprep/${p}`, b])), { level: 1 })], "fastprep.zip");
const results = createResultList({
  element: $("resultList"),
  onView: () => showReport(),
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearReport() {
  reportUrls.forEach((u) => URL.revokeObjectURL(u));
  reportUrls = [];
  $("viewer").querySelector(".nd-viewer-canvas-wrapper iframe")?.remove();
  viewTab("report").hidden = true;
}

function showReport() {
  const html = outputs.find(([p]) => /^sub-[^_/]+\.html$/.test(p)); // sub-<label>.html, not a task page
  if (!html) return;
  clearReport();
  const toUrl = (bytes, type) => {
    reportUrls.push(URL.createObjectURL(new Blob([bytes], { type })));
    return reportUrls.at(-1);
  };
  const frame = document.createElement("iframe");
  frame.title = "fastprep report";
  frame.src = toUrl(reportWithLinks(html[0], outputs, toUrl), "text/html");
  frame.style.cssText = "border:0;width:100%;height:100%;background:#fff";
  $("emptyState").hidden = true;
  $("viewer").querySelector(".nd-viewer-canvas-wrapper").append(frame);
  viewTab("report").hidden = false;
  showView("report");
  $("location").textContent = `Report · sub-${label}`;
}

function setDataset(files) {
  const paths = datasetPaths(files.map((f) => f.webkitRelativePath || f.name));
  const subjects = [...new Set(paths.map((p) => p.split("/")[0]).filter((s) => s.startsWith("sub-")))].sort();
  if (!subjects.length) throw new Error("No sub-* folders found. Choose the BIDS dataset folder.");
  if (active) fail("Cancelled", false);
  const generation = ++previewGeneration;
  dataset = files.map((f, i) => [paths[i], f]);
  label = subjects[0].slice(4);
  const activeSubject = `sub-${label}`;
  outputs = null;
  lastPreviewLocation = "";
  clearReport();
  clearCanvas();
  results.render();
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = `${files.length} files · ${subjects.join(", ")}`;
  $("dropZone").classList.add("has-files");
  $("emptyState").hidden = true;
  $("previewSplit").hidden = false;
  $("datasetSummary").hidden = false;
  $("previewStage").hidden = false;
  $("gl1").hidden = false;
  showView("preview");
  $("runButton").disabled = false;
  const summary = summarizeBidsDataset(dataset, { subject: activeSubject });
  renderDatasetSummary(summary, generation);
  const primary = selectPreviewScan(summary, { subject: activeSubject });
  if (primary) {
    void renderScanPreview(primary, generation);
  } else {
    $("previewStage").hidden = true;
    setPreviewLocation(`${files.length} files (${activeSubject}) · click Run fastprep`);
  }
  status(subjects.length > 1 ? "Several subjects: only the first is processed here." : "Dataset loaded");
  $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
}

function finish(message, success = false) {
  active.cleanup();
  active.worker.terminate();
  active = null;
  progress.end(message, { success });
  $("runButton").disabled = !dataset;
}

function fail(message, error = true) {
  const { reject } = active;
  finish(message);
  if (dataset && !outputs) {
    showView("preview");
  }
  status(message, error);
  reject(new Error(message));
}

function run(signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (!dataset) return reject(new Error("Load a BIDS dataset first."));
    if (active) return reject(new Error("fastprep is already running."));
    $("runButton").disabled = true;
    progress.begin("Preprocessing…");
    const worker = new Worker(new URL("./pipeline-worker.js", import.meta.url), { type: "module" });
    const current = { worker, reject, cleanup: () => signal?.removeEventListener("abort", abort) };
    const abort = () => {
      if (active === current) fail("Cancelled", false);
    };
    active = current;
    signal?.addEventListener("abort", abort, { once: true });
    worker.onerror = (event) => {
      if (active === current) fail(event.message || "The pipeline worker failed to start.");
    };
    worker.onmessage = ({ data }) => {
      if (active !== current) return;
      if (data.log) log.log(data.log, "info");
      if (data.step) $("statusText").textContent = `Running ${data.step}…`;
      if (data.error) return fail(data.error);
      if (data.done) {
        finish("fastprep finished", true);
        try {
          outputs = data.done;
          const zip = zipFile(); // one large allocation: can throw for big runs
          results.render({ report: { description: "Preprocessing report and derivatives (zip)", file: zip } });
          $("outputSection").open = true;
          status(`fastprep finished: ${outputs.length} files`);
          showReport();
          resolve(zip);
        } catch (error) {
          status(error.message, true);
          reject(error);
        }
      }
    };
    worker.postMessage({ base, dataset, options: { labels: [label], synthsr: $("synthsr").value } });
  });
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  if (active) fail("Cancelled", false);
};
$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  try {
    if (files.length) setDataset(files);
  } catch (error) {
    status(error.message, true);
  }
});
bindFileDrop($("dropZone"), async (filesPromise) => {
  try {
    setDataset(await filesPromise);
  } catch (error) {
    status(error.message, true);
  }
});
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent }) => {
    const files = await fetchFiles();
    assertCurrent();
    setDataset(files);
  },
});
$("exampleControl").append(exampleControl);
$("runButton").addEventListener("click", () => run().catch(() => {}));

registerAppAutomation({
  app: APP.id,
  operations: {
    preprocess: async ({ inputs, signal }) => {
      signal?.throwIfAborted();
      setDataset(inputs.dataset);
      const zip = await run(signal);
      return { artifacts: [{ role: "results", file: zip }], provenance: { method: "fastprep", scientificProcessing: true } };
    },
  },
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  active?.worker.terminate();
  clearReport();
});

export default Object.freeze({ workspace, log, info, results });
