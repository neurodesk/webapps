// Arch Analysis: 3D intraoral scan (STL/PLY/OBJ) Bolton ratio, Little's Irregularity Index,
// transverse arch widths, arch-length discrepancy, and rotation-invariant Curve of Spee analyzer.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { buildDentalOutputs, generateDentalArchPairPhantom, populateSelect } from "@neurodesk/dental-core";
import { createMeshWorkspaceController, mountDentalWorkspace } from "@neurodesk/dental-core/workspace";
import { APP, isVerifiedArchPhantom, LOWER_FDIS, UPPER_FDIS } from "./config.js";
import { buildArchAnalysisCsv, buildArchReportJson, computeArchAnalysis } from "./core/archAnalysis.js";
import { renderArchAnalysisReport } from "./display.js";
import examples from "../examples.json";

let upperLandmarks = {};
let lowerLandmarks = {};
let toothWidths = {};
let activeToothFdi = "41";

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "3D digital study model orthodontics",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({ id: "technicalLog", resizable: true }),
  info: createInfoDialog(),
  defaultView: "3d",
  resultViewForStage: (stage) => (stage === "snapshot" ? "3d" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const upperFile = files.find((f) => f.name.includes("upper")) || files[0];
      const lowerFile = files.find((f) => f.name.includes("lower")) || files[1];
      await meshes.loadRole("upper", upperFile, signal);
      assertCurrent();
      await meshes.loadRole("lower", lowerFile, signal);
      assertCurrent();
    } catch (err) {
      ws.progress.reset();
      throw err;
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) {
      ws.setEmptyStateHidden(meshes.anyLoaded());
      meshes.viewer.render();
    } else {
      ws.setEmptyStateHidden(true);
    }
  },
  onCancel: () => meshes?.abortLoad(),
});

const { $ } = ws;

const meshes = createMeshWorkspaceController(ws, {
  slots: [
    { role: "upper", inputId: "upperInput", infoId: "upperFileInfo", dropZoneId: "upperDropZone", label: "upper arch" },
    { role: "lower", inputId: "lowerInput", infoId: "lowerFileInfo", dropZoneId: "lowerDropZone", label: "lower arch" },
  ],
  viewPreset: "occlusal",
  viewPresetSelectId: "viewPreset",
  viewerOptions: {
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
      ws.clearRun({ resetView: false });
      populateToothSelector();
      refreshViewerMeshes();
      $("location").textContent = `Placed tooth ${activeToothFdi} ${pointType} at (${pt.map((v) => v.toFixed(1)).join(", ")}) mm`;
    },
  },
  onSlotLoaded: (role, loaded) => {
    const verified = isVerifiedArchPhantom(role, loaded.file.name, loaded.sha256);
    loaded.verified = verified;
    if (role === "upper") {
      upperLandmarks = verified ? generateDentalArchPairPhantom().landmarks.upper : {};
      for (const fdi of UPPER_FDIS) toothWidths[fdi] = verified ? upperLandmarks[fdi].widthMm : null;
    } else {
      lowerLandmarks = verified ? generateDentalArchPairPhantom().landmarks.lower : {};
      for (const fdi of LOWER_FDIS) toothWidths[fdi] = verified ? lowerLandmarks[fdi].widthMm : null;
    }
    populateToothSelector();
    refreshViewerMeshes();
    return verified
      ? `${loaded.file.name} loaded with verified example landmarks`
      : `${loaded.file.name} loaded — click mesh to place anatomical landmarks`;
  },
  onStateChange: (_states, { loading }) => {
    $("runButton").disabled = loading || !meshes.allLoaded();
  },
});

function refreshViewerMeshes() {
  const activeArch = $("activeArch").value;
  const upper = meshes.states.upper?.mesh;
  const lower = meshes.states.lower?.mesh;
  const primary = activeArch === "upper" ? upper : lower;
  const secondary = activeArch === "upper" ? lower : upper;
  const lmMap = activeArch === "upper" ? upperLandmarks : lowerLandmarks;
  const lms = [];
  const lines = [];
  for (const entry of Object.values(lmMap)) {
    const isActive = entry.fdi === activeToothFdi;
    if (entry.cusp) {
      lms.push({ label: entry.fdi, point: entry.cusp, active: isActive, rgb: isActive ? [250, 204, 21] : [34, 197, 94] });
    }
    if (entry.mesial && isActive) lms.push({ label: `${entry.fdi}M`, point: entry.mesial, active: true, rgb: [56, 189, 248] });
    if (entry.distal && isActive) lms.push({ label: `${entry.fdi}D`, point: entry.distal, active: true, rgb: [249, 115, 22] });
    if (entry.mesial && entry.distal) {
      lines.push({ a: entry.mesial, b: entry.distal, rgb: isActive ? [250, 204, 21] : [148, 163, 184] });
    }
  }
  meshes.viewer.setPrimaryMesh(primary || secondary || null);
  meshes.viewer.setSecondaryMesh(primary && secondary ? secondary : null, null, 0.25);
  meshes.viewer.setOverlays({ landmarks: lms, lines });
  ws.setEmptyStateHidden(Boolean(primary || secondary));
}

function populateToothSelector() {
  const fdis = $("activeArch").value === "upper" ? UPPER_FDIS : LOWER_FDIS;
  if (!fdis.includes(activeToothFdi)) activeToothFdi = fdis[5];
  populateSelect($("activeTooth"), fdis, {
    getValue: (fdi) => fdi,
    getLabel: (fdi) => (Number.isFinite(toothWidths[fdi]) ? `Tooth ${fdi} (${toothWidths[fdi].toFixed(2)} mm)` : `Tooth ${fdi} (unmeasured)`),
    selectedValue: activeToothFdi,
  });
  $("toothWidthMm").value = Number.isFinite(toothWidths[activeToothFdi]) ? String(toothWidths[activeToothFdi]) : "";
}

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
    ws.clearRun({ resetView: false });
    return;
  }
  const val = Number(raw);
  if (Number.isFinite(val) && val >= 2.0 && val <= 20) {
    toothWidths[activeToothFdi] = Number(val.toFixed(3));
    populateToothSelector();
    ws.clearRun({ resetView: false });
  }
});

function runAnalysis(signal) {
  signal?.throwIfAborted();
  const upperState = meshes.states.upper;
  const lowerState = meshes.states.lower;
  if (!upperState || !lowerState || meshes.isLoading()) {
    throw new Error("Load both upper and lower 3D intraoral scan meshes before computing.");
  }
  ws.progress.begin("Computing 3D arch analysis…");
  try {
    const result = computeArchAnalysis({
      upperMesh: upperState.mesh,
      lowerMesh: lowerState.mesh,
      upperLandmarks,
      lowerLandmarks,
      toothWidths,
      isVerifiedPhantom: upperState.verified && lowerState.verified,
    });
    const pngBytes = meshes.viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildArchReportJson(result, {
      upper: { name: upperState.file.name, sha256: upperState.sha256 },
      lower: { name: lowerState.file.name, sha256: lowerState.sha256 },
    });
    const csvText = buildArchAnalysisCsv(result);
    const { files } = buildDentalOutputs([
      { role: "snapshot", description: "3D arch analysis view (PNG)", filename: "arch-analysis-view.png", kind: "png", content: pngBytes },
      { role: "provenance", description: "Arch analysis report (JSON)", filename: "arch-analysis-report.json", kind: "json", content: reportPayload },
      { role: "metrics", description: "Orthodontic arch metrics (CSV)", filename: "arch-analysis-metrics.csv", kind: "csv", content: csvText },
    ]);

    const antLabel = result.bolton.anteriorRatioPct !== null ? `${result.bolton.anteriorRatioPct.toFixed(1)}%` : "unmeasured";
    const ovLabel = result.bolton.overallRatioPct !== null ? `${result.bolton.overallRatioPct.toFixed(1)}%` : "unmeasured";
    return ws.publishRun(
      { result, reportPayload, files },
      {
        files,
        provenance: reportPayload,
        renderReport: (el) => renderArchAnalysisReport(el, result, upperState.file.name, lowerState.file.name),
        statusMessage: `Analysis ready · Bolton Ant ${antLabel} · Overall ${ovLabel}`,
      },
    );
  } catch (err) {
    ws.progress.reset();
    ws.status(err.message, true);
    throw err;
  }
}

$("runButton").addEventListener("click", () => {
  if (meshes.allLoaded() && !meshes.isLoading()) {
    try { runAnalysis(); } catch { /* reported in status bar */ }
  }
});

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {}, signal }) => {
    await meshes.loadRole("upper", inputs.upper[0], signal);
    await meshes.loadRole("lower", inputs.lower[0], signal);
    if (parameters.landmarksJson) {
      const parsed = JSON.parse(parameters.landmarksJson);
      if (parsed.upper) upperLandmarks = parsed.upper;
      if (parsed.lower) lowerLandmarks = parsed.lower;
    }
    if (parameters.toothWidthsJson) {
      toothWidths = { ...toothWidths, ...JSON.parse(parameters.toothWidthsJson) };
    }
    populateToothSelector();
    refreshViewerMeshes();
    return runAnalysis(signal);
  },
});

populateToothSelector();

export default ws.exports();
