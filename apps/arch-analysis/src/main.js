// Arch Analysis: 3D intraoral scan (STL/PLY/OBJ) Bolton ratio, Little's Irregularity Index,
// transverse arch widths, arch-length discrepancy, and Curve of Spee analyzer.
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
import {
  createMeshViewer,
  decodeMeshBytes,
  generateDentalArchPairPhantom,
  sha256Hex,
} from "@neurodesk/dental-core";
import {
  APP,
  DEFAULT_TOOTH_WIDTHS_MM,
  isVerifiedArchPhantom,
  LOWER_FDIS,
  UPPER_FDIS,
} from "./config.js";
import {
  buildArchAnalysisCsv,
  buildArchReportJson,
  computeArchAnalysis,
  deriveArchLandmarksFromMesh,
} from "./core/archAnalysis.js";
import { renderArchAnalysisReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "3D digital study model orthodontics",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let viewMode = "3d";
const toolbar = createViewerToolbar({
  views: [
    { id: "3d", label: "3D Model" },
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

let upperState = null;
let lowerState = null;
let upperLandmarks = {};
let lowerLandmarks = {};
let toothWidths = { ...DEFAULT_TOOTH_WIDTHS_MM };
let activeToothFdi = "41";
let lastRun = null;
let loading = null;
let loadSeq = 0;

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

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
  results.render();
  $("outputSection").open = false;
  if (viewMode === "report") {
    viewMode = "3d";
    toolbar.setView("3d");
    updateViewMode();
  }
}

function refreshViewerMeshes() {
  const activeArch = $("activeArch").value;
  const primary = activeArch === "upper" ? upperState?.mesh : lowerState?.mesh;
  const secondary = activeArch === "upper" ? lowerState?.mesh : upperState?.mesh;
  const lmMap = activeArch === "upper" ? upperLandmarks : lowerLandmarks;
  const lms = Object.values(lmMap).map((entry) => ({
    label: entry.fdi,
    point: entry.cusp,
    active: entry.fdi === activeToothFdi,
    rgb: entry.fdi === activeToothFdi ? [250, 204, 21] : [34, 197, 94],
  }));

  viewer.setPrimaryMesh(primary || secondary || null);
  viewer.setSecondaryMesh(primary && secondary ? secondary : null, null, 0.25);
  viewer.setOverlays({ landmarks: lms });
  $("emptyState").hidden = Boolean(primary || secondary);
}

const viewer = createMeshViewer($("canvas"), {
  onPick: (hit) => {
    const activeArch = $("activeArch").value;
    const map = activeArch === "upper" ? upperLandmarks : lowerLandmarks;
    if (!map[activeToothFdi]) return;
    const prev = map[activeToothFdi];
    const dx = hit.point[0] - prev.cusp[0];
    const dy = hit.point[1] - prev.cusp[1];
    const dz = hit.point[2] - prev.cusp[2];
    map[activeToothFdi] = {
      ...prev,
      cusp: hit.point.map((v) => Number(v.toFixed(3))),
      mesial: [prev.mesial[0] + dx, prev.mesial[1] + dy, prev.mesial[2] + dz],
      distal: [prev.distal[0] + dx, prev.distal[1] + dy, prev.distal[2] + dz],
    };
    clearRunOutput();
    refreshViewerMeshes();
    $("location").textContent = `Moved tooth ${activeToothFdi} cusp to (${hit.point.map((v) => v.toFixed(1)).join(", ")}) mm`;
  },
});

function populateToothSelector() {
  const select = $("activeTooth");
  select.replaceChildren();
  const fdis = $("activeArch").value === "upper" ? UPPER_FDIS : LOWER_FDIS;
  for (const fdi of fdis) {
    const opt = document.createElement("option");
    opt.value = fdi;
    opt.textContent = `Tooth ${fdi} (${toothWidths[fdi].toFixed(2)} mm)`;
    select.append(opt);
  }
  if (!fdis.includes(activeToothFdi)) activeToothFdi = fdis[5];
  select.value = activeToothFdi;
  $("toothWidthMm").value = String(toothWidths[activeToothFdi]);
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

    const verified = isVerifiedArchPhantom(role, file.name, digest);
    const nextState = { file, mesh, sha256: digest, verified };
    if (role === "upper") {
      upperState = nextState;
      upperLandmarks = verified
        ? generateDentalArchPairPhantom().landmarks.upper
        : deriveArchLandmarksFromMesh(mesh, "upper");
      $("upperFileInfo").hidden = false;
      $("upperFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("upperDropZone").classList.add("has-files");
      emitNdFiles($("upperInput"), file);
    } else {
      lowerState = nextState;
      lowerLandmarks = verified
        ? generateDentalArchPairPhantom().landmarks.lower
        : deriveArchLandmarksFromMesh(mesh, "lower");
      $("lowerFileInfo").hidden = false;
      $("lowerFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("lowerDropZone").classList.add("has-files");
      emitNdFiles($("lowerInput"), file);
    }
    if (verified) {
      for (const [fdi, lm] of Object.entries(role === "upper" ? upperLandmarks : lowerLandmarks)) {
        toothWidths[fdi] = lm.widthMm;
      }
    }
    clearRunOutput();
    populateToothSelector();
    refreshViewerMeshes();
    progress.setProgress(0);
    status(`${file.name} loaded (${mesh.vertexCount.toLocaleString()} vertices)`);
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
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const upperFile = files.find((f) => f.name.includes("upper")) || files[0];
    const lowerFile = files.find((f) => f.name.includes("lower")) || files[1];
    await loadMeshRole("upper", upperFile, signal);
    assertCurrent();
    await loadMeshRole("lower", lowerFile, signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("activeArch").addEventListener("change", () => {
  populateToothSelector();
  refreshViewerMeshes();
});
$("activeTooth").addEventListener("change", () => {
  activeToothFdi = $("activeTooth").value;
  $("toothWidthMm").value = String(toothWidths[activeToothFdi]);
  refreshViewerMeshes();
});
$("toothWidthMm").addEventListener("change", () => {
  const val = Number($("toothWidthMm").value);
  if (Number.isFinite(val) && val > 2 && val <= 20) {
    toothWidths[activeToothFdi] = Number(val.toFixed(3));
    populateToothSelector();
    clearRunOutput();
  }
});
$("viewPreset").addEventListener("change", () => {
  viewer.setViewPreset($("viewPreset").value);
});
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
};

function runAnalysis(signal) {
  signal?.throwIfAborted();
  if (!upperState || !lowerState || loading) {
    throw new Error("Load both upper and lower 3D intraoral scan meshes before computing.");
  }
  progress.begin("Computing 3D arch analysis…");
  try {
    const result = computeArchAnalysis({
      upperMesh: upperState.mesh,
      lowerMesh: lowerState.mesh,
      upperLandmarks,
      lowerLandmarks,
      toothWidths,
      isVerifiedPhantom: upperState.verified && lowerState.verified,
    });
    const pngBytes = viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildArchReportJson(result, {
      upper: { name: upperState.file.name, sha256: upperState.sha256 },
      lower: { name: lowerState.file.name, sha256: lowerState.sha256 },
    });
    const csvText = buildArchAnalysisCsv(result);

    const files = {
      snapshot: {
        description: "3D arch analysis view (PNG)",
        file: new File([pngBytes], "arch-analysis-view.png", { type: "image/png" }),
      },
      provenance: {
        description: "Arch analysis report (JSON)",
        file: new File([JSON.stringify(reportPayload, null, 2)], "arch-analysis-report.json", {
          type: "application/json",
        }),
      },
      metrics: {
        description: "Orthodontic arch metrics (CSV)",
        file: new File([csvText], "arch-analysis-metrics.csv", { type: "text/csv" }),
      },
    };
    lastRun = { result, reportPayload, files };
    renderArchAnalysisReport($("report"), result, upperState.file.name, lowerState.file.name);
    results.render(files);
    $("outputSection").open = true;

    const done = `Analysis ready · Bolton Ant ${result.bolton.anteriorRatioPct.toFixed(1)}% · Overall ${result.bolton.overallRatioPct.toFixed(1)}%`;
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
  if (upperState && lowerState && !loading) {
    try {
      runAnalysis();
    } catch {
      // Reported in status bar
    }
  }
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters = {}, signal }) => {
      await loadMeshRole("upper", inputs.upper[0], signal);
      await loadMeshRole("lower", inputs.lower[0], signal);
      if (parameters.toothWidthsJson) {
        const parsed = JSON.parse(parameters.toothWidthsJson);
        toothWidths = { ...toothWidths, ...parsed };
        populateToothSelector();
      }
      return runAnalysis(signal);
    },
  },
});

populateToothSelector();
viewer.setViewPreset("occlusal");

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  viewer.destroy();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
