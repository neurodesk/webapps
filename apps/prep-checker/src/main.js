// Prep Checker: 3D crown preparation axial taper, undercut, and occlusal reduction analyzer.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { buildDentalOutputs } from "@neurodesk/dental-core";
import { createMeshWorkspaceController, mountDentalWorkspace, runInWorker } from "@neurodesk/dental-core/workspace";
import { APP, readPrepSettings } from "./config.js";
import { buildPrepCheckerCsv, buildPrepCheckerReportJson } from "./core/prepChecker.js";
import { renderPrepCheckerReport } from "./display.js";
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
    subtitle: "Crown preparation taper & undercut QA",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { active: true, id: "3d", label: "Taper Map" },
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
  resultViewForStage: (stage) => (stage === "snapshot" || stage === "mesh" ? "3d" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const prepFile = files.find((f) => f.name.includes("prep")) || files[0];
      const oppFile = files.find((f) => f.name.includes("opposing")) || files[1];
      await meshes.loadRole("preparation", prepFile, signal);
      assertCurrent();
      if (oppFile) {
        await meshes.loadRole("opposing", oppFile, signal);
        assertCurrent();
      } else {
        clearOpposingState();
      }
      const settings = example.automation?.parameters;
      if (settings) {
        ws.applyFormValues(
          [
            { key: "arch", id: "archSelect" },
            "toothSide",
            "pathTiltXDeg",
            "pathTiltYDeg",
          ],
          settings,
        );
        refreshViewer();
      }
    } catch (err) {
      ws.progress.reset();
      throw err;
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) {
      ws.setEmptyStateHidden(Boolean(meshes.states.preparation));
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
  $("runButton").disabled = isLoadingMesh || Boolean(activeRunAbort) || !meshes.states.preparation;
}

const meshes = createMeshWorkspaceController(ws, {
  slots: [
    { role: "preparation", inputId: "prepInput", infoId: "prepFileInfo", dropZoneId: "prepDropZone", label: "preparation mesh" },
    { role: "opposing", inputId: "oppInput", infoId: "oppFileInfo", dropZoneId: "oppDropZone", label: "opposing mesh" },
  ],
  viewPreset: "iso",
  viewerOptions: {
    onHover: (hit) => {
      const run = ws.getRun();
      const prepState = meshes.states.preparation;
      if (!hit || !run || !prepState) return;
      const t = hit.triangleIndex * 3;
      const i0 = prepState.mesh.indices[t];
      const i1 = prepState.mesh.indices[t + 1];
      const i2 = prepState.mesh.indices[t + 2];
      const [w0, w1, w2] = hit.bary || [1, 0, 0];
      const deg =
        w0 * run.result.vertexDraftDeg[i0] +
        w1 * run.result.vertexDraftDeg[i1] +
        w2 * run.result.vertexDraftDeg[i2];
      if (Number.isFinite(deg)) {
        $("location").textContent = `Wall draft angle: ${deg.toFixed(1)}°${deg < -0.5 ? " (UNDERCUT)" : ""}`;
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

function clearOpposingState() {
  delete meshes.states.opposing;
  ws.setFileInfo("oppFileInfo", "oppDropZone", "", { hasFiles: false });
  ws.syncCommittedFiles("oppInput", [], { cancelPending: true });
}

function refreshViewer() {
  const prep = meshes.states.preparation?.mesh || null;
  const opp = meshes.states.opposing?.mesh || null;
  const run = ws.getRun();
  meshes.viewer.setPrimaryMesh(prep, run ? run.result.vertexColors : null);
  meshes.viewer.setSecondaryMesh($("showOpposing").checked && opp ? opp : null, null, 0.25);
  ws.setEmptyStateHidden(Boolean(prep));
}

ws.bindSettingsClearOnChange(
  ["archSelect", "pathTiltXDeg", "pathTiltYDeg", "minClearanceMm", "toothSide"],
  refreshViewer,
);
$("showOpposing").addEventListener("change", refreshViewer);
ws.onDestroy(() => activeRunAbort?.abort());

async function runPrepCheck(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  const prepState = meshes.states.preparation;
  const oppState = meshes.states.opposing || null;
  if (!prepState || meshes.isLoading() || activeRunAbort) {
    throw new Error("Load a 3D crown preparation scan before running checks.");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onParentAbort, { once: true });
  activeRunAbort = controller;
  updateRunButton();
  ws.progress.begin("Analyzing crown preparation…");
  try {
    const settings = readPrepSettings(
      paramOverrides || ws.readFormValues([
        { key: "arch", id: "archSelect" },
        "pathTiltXDeg",
        "pathTiltYDeg",
        "minClearanceMm",
        "toothSide",
      ]),
    );
    const result = await runInWorker(
      workerUrl,
      { prepMesh: prepState.mesh, opposingMesh: oppState?.mesh || null, settings },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: "Prep worker error",
        onProgress: (value) => ws.progress.setProgress(value),
      },
    );
    if (examples.some((example) => example.files.some((file) => file.sha256 === prepState.sha256))) {
      result.warnings.push("Optical scan of a prepared bench specimen. The initial insertion axis is an estimate. The surface includes the preparation margin.");
    }
    ws.setRun({ result });
    refreshViewer();
    const pngBytes = meshes.viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildPrepCheckerReportJson(result, {
      preparation: { name: prepState.file.name, sha256: prepState.sha256 },
      opposing: oppState ? { name: oppState.file.name, sha256: oppState.sha256 } : null,
    });
    const csvText = buildPrepCheckerCsv(result);
    const { files } = buildDentalOutputs([
      { role: "snapshot", description: "Preparation taper & undercut map (PNG)", filename: "prep-checker-view.png", kind: "png", content: pngBytes },
      { role: "mesh", description: "Color-coded draft-angle mesh (PLY)", filename: "prep-checker-taper.ply", kind: "binary", content: result.taperPlyBytes },
      { role: "provenance", description: "Preparation QA report (JSON)", filename: "prep-checker-report.json", kind: "json", content: reportPayload },
      { role: "metrics", description: "Taper & clearance metrics (CSV)", filename: "prep-checker-metrics.csv", kind: "csv", content: csvText },
    ]);

    const done = `Prep check ready · TOC ${result.metrics.totalOcclusalConvergenceDeg.toFixed(1)}° · Undercut ${result.metrics.undercutAreaMm2.toFixed(1)} mm²`;
    return ws.publishRun(
      { result },
      {
        files,
        provenance: reportPayload,
        renderReport: (el) => renderPrepCheckerReport(el, result, prepState.file.name, oppState?.file.name ?? null),
        statusMessage: done,
      },
    );
  } catch (err) {
    ws.progress.reset();
    ws.status(err.name === "AbortError" ? "Analysis cancelled" : err.message, err.name !== "AbortError");
    throw err;
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
    if (activeRunAbort === controller) activeRunAbort = null;
    updateRunButton();
  }
}

$("runButton").addEventListener("click", () => {
  if (meshes.states.preparation && !meshes.isLoading() && !activeRunAbort) {
    void runPrepCheck().catch(() => {});
  }
});

ws.registerAutomation({
  check: async ({ inputs, parameters = {}, signal }) => {
    await meshes.loadRole("preparation", inputs.preparation[0], signal);
    if (inputs.opposing?.length) {
      await meshes.loadRole("opposing", inputs.opposing[0], signal);
    } else {
      // Clear any stale antagonist from a prior invocation
      clearOpposingState();
      refreshViewer();
    }
    return runPrepCheck(parameters, signal);
  },
});

export default ws.exports();
