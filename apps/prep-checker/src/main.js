// Prep Checker: 3D crown preparation axial taper, undercut, and occlusal reduction analyzer.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { createMeshViewer, decodeMeshBytes, sha256Hex } from "@neurodesk/dental-core";
import { APP, readPrepSettings } from "./config.js";
import {
  buildPrepCheckerCsv,
  buildPrepCheckerReportJson,
  computeCrownPrepAnalysis,
} from "./core/prepChecker.js";
import { renderPrepCheckerReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Crown preparation taper & undercut QA",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let viewMode = "3d";
const toolbar = createViewerToolbar({
  views: [
    { id: "3d", label: "Taper Map" },
    { id: "report", label: "Report" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  onViewChange: (id) => {
    viewMode = id;
    updateViewMode();
  },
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
  onView: () => {
    viewMode = "report";
    toolbar.setView("report");
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let prepState = null;
let oppState = null;
let lastRun = null;
let loading = null;
let loadSeq = 0;

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

const viewer = createMeshViewer($("canvas"), {
  onHover: (hit) => {
    if (!hit || !lastRun || !prepState) return;
    const i0 = prepState.mesh.indices[hit.triangleIndex * 3];
    const deg = lastRun.result.vertexDraftDeg[i0];
    if (Number.isFinite(deg)) {
      $("location").textContent = `Wall draft angle: ${deg.toFixed(1)}°${deg < -0.5 ? " (UNDERCUT)" : ""}`;
    }
  },
});

function updateViewMode() {
  const showReport = viewMode === "report" && Boolean(lastRun);
  $("canvas").hidden = showReport;
  $("report").hidden = !showReport;
  if (!showReport) {
    $("emptyState").hidden = Boolean(prepState);
    viewer.render();
  } else {
    $("emptyState").hidden = true;
  }
}

function clearRunOutput() {
  lastRun = null;
  results.render();
  $("outputSection").open = false;
  if (viewMode === "report") {
    viewMode = "3d";
    toolbar.setView("3d");
    updateViewMode();
  }
}

function refreshViewer() {
  viewer.setPrimaryMesh(prepState?.mesh || null, lastRun ? lastRun.result.vertexColors : null);
  viewer.setSecondaryMesh($("showOpposing").checked && oppState ? oppState.mesh : null, null, 0.25);
  $("emptyState").hidden = Boolean(prepState);
}

function emitNdFiles(inputEl, file, cancelPending = false) {
  inputEl.dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: { files: file ? [file] : [], ...(cancelPending ? { cancelPending: true } : {}) },
    }),
  );
}

async function loadRole(role, file, signal) {
  const seq = ++loadSeq;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  $("runButton").disabled = true;
  progress.begin(`Loading ${role} mesh…`);
  status(`Loading ${role} mesh…`);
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
    if (role === "preparation") {
      prepState = next;
      $("prepFileInfo").hidden = false;
      $("prepFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("prepDropZone").classList.add("has-files");
      emitNdFiles($("prepInput"), file);
    } else {
      oppState = next;
      $("oppFileInfo").hidden = false;
      $("oppFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("oppDropZone").classList.add("has-files");
      emitNdFiles($("oppInput"), file);
    }
    clearRunOutput();
    refreshViewer();
    progress.setProgress(0);
    status(`${file.name} loaded`);
  } catch (err) {
    const inputEl = role === "preparation" ? $("prepInput") : $("oppInput");
    const prev = role === "preparation" ? prepState : oppState;
    emitNdFiles(inputEl, prev?.file ?? null, true);
    progress.reset();
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    $("runButton").disabled = !prepState;
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function importRole(role, filesPromise) {
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((files) => loadRole(role, files[0]))
    .catch((error) =>
      status(
        error.name === "AbortError" ? "Loading cancelled" : error.message,
        error.name !== "AbortError",
      ),
    );
}

$("prepInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRole("preparation", files);
});
$("oppInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRole("opposing", files);
});
bindFileDrop($("prepDropZone"), (files) => importRole("preparation", files));
bindFileDrop($("oppDropZone"), (files) => importRole("opposing", files));

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const prepFile = files.find((f) => f.name.includes("prep")) || files[0];
    const oppFile = files.find((f) => f.name.includes("opposing")) || files[1];
    await loadRole("preparation", prepFile, signal);
    assertCurrent();
    if (oppFile) {
      await loadRole("opposing", oppFile, signal);
      assertCurrent();
    }
  },
});
$("exampleControl").append(exampleControl);

for (const id of ["pathTiltXDeg", "pathTiltYDeg", "minClearanceMm"]) {
  $(id).addEventListener("change", clearRunOutput);
}
$("showOpposing").addEventListener("change", refreshViewer);
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
};

function runPrepCheck(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  if (!prepState || loading) {
    throw new Error("Load a 3D crown preparation scan before running checks.");
  }
  progress.begin("Analyzing crown preparation…");
  try {
    const settings = readPrepSettings(
      paramOverrides || {
        pathTiltXDeg: $("pathTiltXDeg").value,
        pathTiltYDeg: $("pathTiltYDeg").value,
        minClearanceMm: $("minClearanceMm").value,
      },
    );
    const result = computeCrownPrepAnalysis({
      prepMesh: prepState.mesh,
      opposingMesh: oppState?.mesh || null,
      settings,
    });
    lastRun = { result };
    refreshViewer();
    const pngBytes = viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildPrepCheckerReportJson(result, {
      preparation: { name: prepState.file.name, sha256: prepState.sha256 },
      opposing: oppState ? { name: oppState.file.name, sha256: oppState.sha256 } : null,
    });
    const csvText = buildPrepCheckerCsv(result);

    const files = {
      snapshot: {
        description: "Preparation taper & undercut map (PNG)",
        file: new File([pngBytes], "prep-checker-view.png", { type: "image/png" }),
      },
      mesh: {
        description: "Color-coded draft-angle mesh (PLY)",
        file: new File([result.taperPlyBytes], "prep-checker-taper.ply", {
          type: "application/octet-stream",
        }),
      },
      provenance: {
        description: "Preparation QA report (JSON)",
        file: new File([JSON.stringify(reportPayload, null, 2)], "prep-checker-report.json", {
          type: "application/json",
        }),
      },
      metrics: {
        description: "Taper & clearance metrics (CSV)",
        file: new File([csvText], "prep-checker-metrics.csv", { type: "text/csv" }),
      },
    };
    renderPrepCheckerReport($("report"), result, prepState.file.name, oppState?.file.name ?? null);
    results.render(files);
    $("outputSection").open = true;

    const done = `Prep check ready · TOC ${result.metrics.totalOcclusalConvergenceDeg.toFixed(1)}° · Undercut ${result.metrics.undercutAreaMm2.toFixed(1)} mm²`;
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: reportPayload,
    };
  } catch (err) {
    progress.reset();
    status(err.message, true);
    throw err;
  }
}

$("runButton").addEventListener("click", () => {
  if (prepState && !loading) {
    try {
      runPrepCheck();
    } catch {
      // Reported in status bar
    }
  }
});

registerAppAutomation({
  app: APP.id,
  operations: {
    check: async ({ inputs, parameters = {}, signal }) => {
      await loadRole("preparation", inputs.preparation[0], signal);
      if (inputs.opposing?.length) {
        await loadRole("opposing", inputs.opposing[0], signal);
      }
      return runPrepCheck(parameters, signal);
    },
  },
});

viewer.setViewPreset("iso");
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  viewer.destroy();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
