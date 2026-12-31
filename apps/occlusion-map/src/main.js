// Occlusion Map: 3D articulated upper/lower intraoral scan occlusal contact & clearance mapper.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { createMeshViewer, decodeMeshBytes, sha256Hex } from "@neurodesk/dental-core";
import { APP, readOcclusionSettings } from "./config.js";
import { buildOcclusionCsv, buildOcclusionReportJson } from "./core/occlusionMap.js";
import { renderOcclusionReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "3D occlusal contact & clearance heatmap",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let viewMode = "heatmap";
const toolbar = createViewerToolbar({
  views: [
    { active: true, id: "heatmap", label: "Heatmap" },
    { id: "report", label: "Report" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !lastRun) return toolbar.setActive(viewMode);
  viewMode = detail.value;
  updateViewMode();
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    viewMode = (stage === "heatmap" || stage === "mesh") ? "3d" : "report";
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let upperState = null;
let lowerState = null;
let lastRun = null;
let loading = null;
let activeWorker = null;
let activeReject = null;
let loadSeq = 0;

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function cancelActiveWorker() {
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
    const rej = activeReject;
    activeReject = null;
    if (rej) rej(new DOMException("Mapping cancelled", "AbortError"));
  }
}

const viewer = createMeshViewer($("canvas"), {
  onHover: (hit) => {
    if (!hit || !lastRun) return;
    const { primaryMesh, signedDistances, validMask } = lastRun.result;
    const t = hit.triangleIndex * 3;
    const i0 = primaryMesh.indices[t];
    const i1 = primaryMesh.indices[t + 1];
    const i2 = primaryMesh.indices[t + 2];
    if (!validMask[i0] || !validMask[i1] || !validMask[i2]) {
      $("location").textContent = "Clearance: outside matched overlap";
      return;
    }
    const [w0, w1, w2] = hit.bary || [1, 0, 0];
    const d = w0 * signedDistances[i0] + w1 * signedDistances[i1] + w2 * signedDistances[i2];
    if (Number.isFinite(d)) {
      $("location").textContent = `Clearance: ${d.toFixed(3)} mm (${(d * 1000).toFixed(0)} µm)`;
    }
  },
});

function updateViewMode() {
  const showReport = viewMode === "report" && Boolean(lastRun);
  $("canvas").hidden = showReport;
  $("report").hidden = !showReport;
  if (!showReport) {
    $("emptyState").hidden = Boolean(upperState || lowerState);
    viewer.render();
  } else {
    $("emptyState").hidden = true;
  }
}

function clearRunOutput() {
  lastRun = null;
  $("report").replaceChildren();
  results.render();
  $("outputSection").open = false;
  if (viewMode === "report") {
    viewMode = "heatmap";
    toolbar.setActive("heatmap");
    updateViewMode();
  }
}

function refreshViewer() {
  const target = $("targetArch").value;
  const primary = target === "upper" ? upperState?.mesh : lowerState?.mesh;
  const opposing = target === "upper" ? lowerState?.mesh : upperState?.mesh;
  const colors = lastRun ? lastRun.result.vertexColors : null;
  viewer.setPrimaryMesh(primary || opposing || null, colors);
  viewer.setSecondaryMesh($("showOpposing").checked && primary && opposing ? opposing : null, null, 0.2);
  $("emptyState").hidden = Boolean(primary || opposing);
}

function emitNdFiles(inputEl, file, cancelPending = false) {
  inputEl.dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: { files: file ? [file] : [], ...(cancelPending ? { cancelPending: true } : {}) },
    }),
  );
}

async function loadMeshRole(role, file, signal) {
  cancelActiveWorker();
  const seq = ++loadSeq;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  $("runButton").disabled = true;
  progress.begin(`Loading ${role} arch…`);
  status(`Loading ${role} arch…`);
  try {
    if (!file || !file.size) throw new Error(`Choose a nonempty ${role} STL, PLY, or OBJ mesh.`);
    const buf = await file.arrayBuffer();
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;
    const bytes = new Uint8Array(buf);
    const mesh = decodeMeshBytes(bytes, file.name);
    const digest = await sha256Hex(bytes);
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;

    const next = { file, mesh, sha256: digest };
    if (role === "upper") {
      upperState = next;
      $("upperFileInfo").hidden = false;
      $("upperFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("upperDropZone").classList.add("has-files");
      emitNdFiles($("upperInput"), file);
    } else {
      lowerState = next;
      $("lowerFileInfo").hidden = false;
      $("lowerFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("lowerDropZone").classList.add("has-files");
      emitNdFiles($("lowerInput"), file);
    }
    clearRunOutput();
    refreshViewer();
    progress.setProgress(0);
    status(`${file.name} loaded`);
  } catch (err) {
    const inputEl = role === "upper" ? $("upperInput") : $("lowerInput");
    const prev = role === "upper" ? upperState : lowerState;
    emitNdFiles(inputEl, prev?.file ?? null, true);
    progress.reset();
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    $("runButton").disabled = !(upperState && lowerState);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function importRoleFiles(role, filesPromise) {
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((files) => loadMeshRole(role, files[0]))
    .catch((error) =>
      status(
        error.name === "AbortError" ? "Loading cancelled" : error.message,
        error.name !== "AbortError",
      ),
    );
}

$("upperInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRoleFiles("upper", files);
});
$("lowerInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRoleFiles("lower", files);
});
bindFileDrop($("upperDropZone"), (files) => importRoleFiles("upper", files));
bindFileDrop($("lowerDropZone"), (files) => importRoleFiles("lower", files));

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const upperFile = files.find((f) => f.name.includes("upper")) || files[0];
      const lowerFile = files.find((f) => f.name.includes("lower")) || files[1];
      await loadMeshRole("upper", upperFile, signal);
      assertCurrent();
      await loadMeshRole("lower", lowerFile, signal);
      assertCurrent();
    } catch (err) {
      progress.reset();
      throw err;
    }
  },
});
$("exampleControl").append(exampleControl);

for (const id of ["targetArch", "contactThresholdMm", "nearThresholdMm", "displayMaxMm", "xAxisConvention"]) {
  $(id).addEventListener("change", () => {
    clearRunOutput();
    refreshViewer();
  });
}
$("showOpposing").addEventListener("change", refreshViewer);
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  cancelActiveWorker();
};

function runOcclusionWorker(upperMesh, lowerMesh, settings, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Mapping cancelled", "AbortError"));
      return;
    }
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    activeWorker = worker;
    activeReject = reject;
    const onAbort = () => cancelActiveWorker();
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "progress") {
        progress.setProgress(msg.value);
      } else if (msg.type === "done") {
        signal?.removeEventListener("abort", onAbort);
        worker.terminate();
        activeWorker = null;
        activeReject = null;
        resolve(msg.result);
      } else if (msg.type === "error") {
        signal?.removeEventListener("abort", onAbort);
        worker.terminate();
        activeWorker = null;
        activeReject = null;
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (err) => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      activeWorker = null;
      activeReject = null;
      reject(new Error(err.message || "Occlusion worker error"));
    };
    worker.postMessage({ upperMesh, lowerMesh, settings });
  });
}

async function runOcclusionMap(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  if (!upperState || !lowerState || loading || activeWorker) {
    throw new Error("Load both upper and lower articulated 3D arches before mapping.");
  }
  $("runButton").disabled = true;
  progress.begin("Computing occlusal distance map…");
  try {
    const settings = readOcclusionSettings(
      paramOverrides || {
        targetArch: $("targetArch").value,
        contactThresholdMm: $("contactThresholdMm").value,
        nearThresholdMm: $("nearThresholdMm").value,
        displayMaxMm: $("displayMaxMm").value,
        xAxisConvention: $("xAxisConvention").value,
      },
    );
    const workerResult = await runOcclusionWorker(upperState.mesh, lowerState.mesh, settings, signal);
    const primaryMesh = settings.targetArch === "upper" ? upperState.mesh : lowerState.mesh;
    const opposingMesh = settings.targetArch === "upper" ? lowerState.mesh : upperState.mesh;
    const result = { ...workerResult, primaryMesh, opposingMesh };

    lastRun = { result };
    refreshViewer();
    const pngBytes = viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildOcclusionReportJson(result, {
      upper: { name: upperState.file.name, sha256: upperState.sha256 },
      lower: { name: lowerState.file.name, sha256: lowerState.sha256 },
    });
    const csvText = buildOcclusionCsv(result);

    const files = {
      heatmap: {
        description: "Occlusal clearance heatmap (PNG)",
        file: new File([pngBytes], "occlusion-map-heatmap.png", { type: "image/png" }),
      },
      mesh: {
        description: "Color-coded clearance mesh (PLY)",
        file: new File([result.coloredPlyBytes], "occlusion-map-colored.ply", {
          type: "application/octet-stream",
        }),
      },
      provenance: {
        description: "Occlusal contact report (JSON)",
        file: new File([JSON.stringify(reportPayload, null, 2)], "occlusion-map-report.json", {
          type: "application/json",
        }),
      },
      metrics: {
        description: "Occlusal balance metrics (CSV)",
        file: new File([csvText], "occlusion-map-metrics.csv", { type: "text/csv" }),
      },
    };
    renderOcclusionReport($("report"), result, upperState.file.name, lowerState.file.name);
    results.render(files);
    $("outputSection").open = true;

    const minLabel = result.metrics.minClearanceMm !== null ? `${result.metrics.minClearanceMm.toFixed(2)} mm` : "unmatched";
    const done = `Occlusion map ready · Contact ${result.metrics.contactAreaMm2.toFixed(1)} mm² · Min ${minLabel}`;
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: reportPayload,
    };
  } catch (err) {
    progress.reset();
    status(err.name === "AbortError" ? "Mapping cancelled" : err.message, err.name !== "AbortError");
    throw err;
  } finally {
    $("runButton").disabled = !(upperState && lowerState);
  }
}

$("runButton").addEventListener("click", () => {
  if (upperState && lowerState && !loading && !activeWorker) {
    void runOcclusionMap().catch(() => {});
  }
});

registerAppAutomation({
  app: APP.id,
  operations: {
    map: async ({ inputs, parameters = {}, signal }) => {
      await loadMeshRole("upper", inputs.upper[0], signal);
      await loadMeshRole("lower", inputs.lower[0], signal);
      return runOcclusionMap(parameters, signal);
    },
  },
});

viewer.setViewPreset("occlusal");
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  cancelActiveWorker();
  viewer.destroy();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
