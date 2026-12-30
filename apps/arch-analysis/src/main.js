// Arch Analysis: 3D intraoral scan (STL/PLY/OBJ) Bolton ratio, Little's Irregularity Index,
// transverse arch widths, arch-length discrepancy, and rotation-invariant Curve of Spee analyzer.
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
import {
  createMeshViewer,
  decodeMeshBytes,
  generateDentalArchPairPhantom,
  sha256Hex,
} from "@neurodesk/dental-core";
import {
  APP,
  isVerifiedArchPhantom,
  LOWER_FDIS,
  UPPER_FDIS,
} from "./config.js";
import {
  buildArchAnalysisCsv,
  buildArchReportJson,
  computeArchAnalysis,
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
    { active: true, id: "3d", label: "3D Model" },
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
    viewMode = stage === "snapshot" ? "3d" : "report";
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let upperState = null;
let lowerState = null;
let upperLandmarks = {};
let lowerLandmarks = {};
let toothWidths = {};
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
  $("report").replaceChildren();
  results.render();
  $("outputSection").open = false;
  if (viewMode === "report") {
    viewMode = "3d";
    toolbar.setActive("3d");
    updateViewMode();
  }
}

function refreshViewerMeshes() {
  const activeArch = $("activeArch").value;
  const primary = activeArch === "upper" ? upperState?.mesh : lowerState?.mesh;
  const secondary = activeArch === "upper" ? lowerState?.mesh : upperState?.mesh;
  const lmMap = activeArch === "upper" ? upperLandmarks : lowerLandmarks;
  const lms = [];
  const lines = [];
  for (const entry of Object.values(lmMap)) {
    const isActive = entry.fdi === activeToothFdi;
    if (entry.cusp) {
      lms.push({
        label: entry.fdi,
        point: entry.cusp,
        active: isActive,
        rgb: isActive ? [250, 204, 21] : [34, 197, 94],
      });
    }
    if (entry.mesial && isActive) {
      lms.push({ label: `${entry.fdi}M`, point: entry.mesial, active: true, rgb: [56, 189, 248] });
    }
    if (entry.distal && isActive) {
      lms.push({ label: `${entry.fdi}D`, point: entry.distal, active: true, rgb: [249, 115, 22] });
    }
    if (entry.mesial && entry.distal) {
      lines.push({ a: entry.mesial, b: entry.distal, rgb: isActive ? [250, 204, 21] : [148, 163, 184] });
    }
  }

  viewer.setPrimaryMesh(primary || secondary || null);
  viewer.setSecondaryMesh(primary && secondary ? secondary : null, null, 0.25);
  viewer.setOverlays({ landmarks: lms, lines });
  $("emptyState").hidden = Boolean(primary || secondary);
}

const viewer = createMeshViewer($("canvas"), {
  onPick: (hit) => {
    const activeArch = $("activeArch").value;
    const map = activeArch === "upper" ? upperLandmarks : lowerLandmarks;
    const pointType = $("pickPointType").value;
    const prev = map[activeToothFdi] || { fdi: activeToothFdi };
    const pt = hit.point.map((v) => Number(v.toFixed(3)));
    const next = { ...prev, [pointType]: pt, confirmed: true };
    if (next.mesial && next.distal) {
      const w = Math.hypot(
        next.mesial[0] - next.distal[0],
        next.mesial[1] - next.distal[1],
        next.mesial[2] - next.distal[2],
      );
      if (w >= 2.0 && w <= 20.0) {
        next.widthMm = Number(w.toFixed(3));
        toothWidths[activeToothFdi] = next.widthMm;
      }
    }
    map[activeToothFdi] = next;
    clearRunOutput();
    populateToothSelector();
    refreshViewerMeshes();
    $("location").textContent = `Placed tooth ${activeToothFdi} ${pointType} at (${pt.map((v) => v.toFixed(1)).join(", ")}) mm`;
  },
});

function populateToothSelector() {
  const select = $("activeTooth");
  select.replaceChildren();
  const fdis = $("activeArch").value === "upper" ? UPPER_FDIS : LOWER_FDIS;
  for (const fdi of fdis) {
    const opt = document.createElement("option");
    opt.value = fdi;
    const w = toothWidths[fdi];
    opt.textContent = Number.isFinite(w) ? `Tooth ${fdi} (${w.toFixed(2)} mm)` : `Tooth ${fdi} (unmeasured)`;
    select.append(opt);
  }
  if (!fdis.includes(activeToothFdi)) activeToothFdi = fdis[5];
  select.value = activeToothFdi;
  $("toothWidthMm").value = Number.isFinite(toothWidths[activeToothFdi]) ? String(toothWidths[activeToothFdi]) : "";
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
      upperLandmarks = verified ? generateDentalArchPairPhantom().landmarks.upper : {};
      for (const fdi of UPPER_FDIS) {
        toothWidths[fdi] = verified ? upperLandmarks[fdi].widthMm : null;
      }
      $("upperFileInfo").hidden = false;
      $("upperFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("upperDropZone").classList.add("has-files");
      emitNdFiles($("upperInput"), file);
    } else {
      lowerState = nextState;
      lowerLandmarks = verified ? generateDentalArchPairPhantom().landmarks.lower : {};
      for (const fdi of LOWER_FDIS) {
        toothWidths[fdi] = verified ? lowerLandmarks[fdi].widthMm : null;
      }
      $("lowerFileInfo").hidden = false;
      $("lowerFileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("lowerDropZone").classList.add("has-files");
      emitNdFiles($("lowerInput"), file);
    }
    clearRunOutput();
    populateToothSelector();
    refreshViewerMeshes();
    progress.setProgress(0);
    status(
      verified
        ? `${file.name} loaded with verified example landmarks`
        : `${file.name} loaded — click mesh to place anatomical landmarks`,
    );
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

$("activeArch").addEventListener("change", () => {
  populateToothSelector();
  refreshViewerMeshes();
});
$("activeTooth").addEventListener("change", () => {
  activeToothFdi = $("activeTooth").value;
  $("toothWidthMm").value = Number.isFinite(toothWidths[activeToothFdi]) ? String(toothWidths[activeToothFdi]) : "";
  refreshViewerMeshes();
});
$("toothWidthMm").addEventListener("change", () => {
  const raw = $("toothWidthMm").value.trim();
  if (!raw) {
    toothWidths[activeToothFdi] = null;
    populateToothSelector();
    clearRunOutput();
    return;
  }
  const val = Number(raw);
  if (Number.isFinite(val) && val >= 2.0 && val <= 20) {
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

    const antLabel = result.bolton.anteriorRatioPct !== null ? `${result.bolton.anteriorRatioPct.toFixed(1)}%` : "unmeasured";
    const ovLabel = result.bolton.overallRatioPct !== null ? `${result.bolton.overallRatioPct.toFixed(1)}%` : "unmeasured";
    const done = `Analysis ready · Bolton Ant ${antLabel} · Overall ${ovLabel}`;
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
      if (parameters.landmarksJson) {
        const parsed = JSON.parse(parameters.landmarksJson);
        if (parsed.upper) upperLandmarks = parsed.upper;
        if (parsed.lower) lowerLandmarks = parsed.lower;
      }
      if (parameters.toothWidthsJson) {
        const parsed = JSON.parse(parameters.toothWidthsJson);
        toothWidths = { ...toothWidths, ...parsed };
      }
      populateToothSelector();
      refreshViewerMeshes();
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
