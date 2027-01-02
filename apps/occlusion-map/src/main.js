// Occlusion Map: 3D articulated upper/lower intraoral scan occlusal contact & clearance mapper.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { buildDentalOutputs } from "@neurodesk/dental-core";
import { createMeshWorkspaceController, mountDentalWorkspace, runInWorker } from "@neurodesk/dental-core/workspace";
import { APP, readOcclusionSettings } from "./config.js";
import { buildOcclusionCsv, buildOcclusionReportJson } from "./core/occlusionMap.js";
import { renderOcclusionReport } from "./display.js";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";

let activeRunAbort = null;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "3D occlusal contact & clearance heatmap",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({ id: "technicalLog", resizable: true }),
  info: createInfoDialog(),
  defaultView: "heatmap",
  resultViewForStage: (stage) => (stage === "heatmap" || stage === "mesh" ? "heatmap" : "report"),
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
  onCancel: () => {
    meshes?.abortLoad();
    activeRunAbort?.abort();
  },
});

const { $ } = ws;

function updateRunButton(isLoadingMesh = meshes.isLoading()) {
  $("runButton").disabled = isLoadingMesh || Boolean(activeRunAbort) || !meshes.allLoaded();
}

const meshes = createMeshWorkspaceController(ws, {
  slots: [
    { role: "upper", inputId: "upperInput", infoId: "upperFileInfo", dropZoneId: "upperDropZone", label: "upper arch" },
    { role: "lower", inputId: "lowerInput", infoId: "lowerFileInfo", dropZoneId: "lowerDropZone", label: "lower arch" },
  ],
  viewPreset: "occlusal",
  viewerOptions: {
    onHover: (hit) => {
      const run = ws.getRun();
      if (!hit || !run) return;
      const { primaryMesh, signedDistances, validMask } = run.result;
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
  },
  onSlotLoaded: () => {
    refreshViewer();
  },
  onStateChange: (_states, { loading }) => {
    if (loading) activeRunAbort?.abort();
    updateRunButton(loading);
  },
});

function refreshViewer() {
  const target = $("targetArch").value;
  const upper = meshes.states.upper?.mesh;
  const lower = meshes.states.lower?.mesh;
  const primary = target === "upper" ? upper : lower;
  const opposing = target === "upper" ? lower : upper;
  const run = ws.getRun();
  const colors = run ? run.result.vertexColors : null;
  meshes.viewer.setPrimaryMesh(primary || opposing || null, colors);
  meshes.viewer.setSecondaryMesh($("showOpposing").checked && primary && opposing ? opposing : null, null, 0.2);
  ws.setEmptyStateHidden(Boolean(primary || opposing));
}

ws.bindSettingsClearOnChange(
  ["targetArch", "contactThresholdMm", "nearThresholdMm", "displayMaxMm", "xAxisConvention"],
  refreshViewer,
);
$("showOpposing").addEventListener("change", refreshViewer);
ws.onDestroy(() => activeRunAbort?.abort());

async function runOcclusionMap(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  const upperState = meshes.states.upper;
  const lowerState = meshes.states.lower;
  if (!upperState || !lowerState || meshes.isLoading() || activeRunAbort) {
    throw new Error("Load both upper and lower articulated 3D arches before mapping.");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onParentAbort, { once: true });
  activeRunAbort = controller;
  updateRunButton();
  ws.progress.begin("Computing occlusal distance map…");
  try {
    const settings = readOcclusionSettings(
      paramOverrides || ws.readFormValues([
        "targetArch",
        "contactThresholdMm",
        "nearThresholdMm",
        "displayMaxMm",
        "xAxisConvention",
      ]),
    );
    const workerResult = await runInWorker(
      workerUrl,
      { upperMesh: upperState.mesh, lowerMesh: lowerState.mesh, settings },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: "Occlusion worker error",
        onProgress: (value) => ws.progress.setProgress(value),
      },
    );
    const primaryMesh = settings.targetArch === "upper" ? upperState.mesh : lowerState.mesh;
    const opposingMesh = settings.targetArch === "upper" ? lowerState.mesh : upperState.mesh;
    const result = { ...workerResult, primaryMesh, opposingMesh };

    ws.setRun({ result });
    refreshViewer();
    const pngBytes = meshes.viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildOcclusionReportJson(result, {
      upper: { name: upperState.file.name, sha256: upperState.sha256 },
      lower: { name: lowerState.file.name, sha256: lowerState.sha256 },
    });
    const csvText = buildOcclusionCsv(result);
    const { files } = buildDentalOutputs([
      { role: "heatmap", description: "Occlusal clearance heatmap (PNG)", filename: "occlusion-map-heatmap.png", kind: "png", content: pngBytes },
      { role: "mesh", description: "Color-coded clearance mesh (PLY)", filename: "occlusion-map-colored.ply", kind: "binary", content: result.coloredPlyBytes },
      { role: "provenance", description: "Occlusal contact report (JSON)", filename: "occlusion-map-report.json", kind: "json", content: reportPayload },
      { role: "metrics", description: "Occlusal balance metrics (CSV)", filename: "occlusion-map-metrics.csv", kind: "csv", content: csvText },
    ]);

    const minLabel = result.metrics.minClearanceMm !== null ? `${result.metrics.minClearanceMm.toFixed(2)} mm` : "unmatched";
    const done = `Occlusion map ready · Contact ${result.metrics.contactAreaMm2.toFixed(1)} mm² · Min ${minLabel}`;
    return ws.publishRun(
      { result },
      {
        files,
        provenance: reportPayload,
        renderReport: (el) => renderOcclusionReport(el, result, upperState.file.name, lowerState.file.name),
        statusMessage: done,
      },
    );
  } catch (err) {
    ws.progress.reset();
    ws.status(err.name === "AbortError" ? "Mapping cancelled" : err.message, err.name !== "AbortError");
    throw err;
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
    if (activeRunAbort === controller) activeRunAbort = null;
    updateRunButton();
  }
}

$("runButton").addEventListener("click", () => {
  if (meshes.allLoaded() && !meshes.isLoading() && !activeRunAbort) {
    void runOcclusionMap().catch(() => {});
  }
});

ws.registerAutomation({
  map: async ({ inputs, parameters = {}, signal }) => {
    await meshes.loadRole("upper", inputs.upper[0], signal);
    await meshes.loadRole("lower", inputs.lower[0], signal);
    return runOcclusionMap(parameters, signal);
  },
});

export default ws.exports();
