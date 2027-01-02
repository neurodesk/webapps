// IOS Superimpose: longitudinal T1/T2 3D intraoral scan trimmed-ICP registration & wear mapper.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { buildDentalOutputs } from "@neurodesk/dental-core";
import { createMeshWorkspaceController, mountDentalWorkspace, runInWorker } from "@neurodesk/dental-core/workspace";
import { APP, readSuperimposeSettings } from "./config.js";
import { buildIosSuperimposeCsv, buildIosSuperimposeReportJson } from "./core/iosSuperimpose.js";
import { renderIosSuperimposeReport } from "./display.js";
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
    subtitle: "Longitudinal 3D IOS registration & wear",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { active: true, id: "heatmap", label: "Deviation" },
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
  resultViewForStage: (stage) => (stage === "heatmap" || stage === "aligned" || stage === "deviation" ? "heatmap" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const f1 = files.find((f) => f.name.includes("t1")) || files[0];
      const f2 = files.find((f) => f.name.includes("t2")) || files[1];
      await meshes.loadRole("baseline", f1, signal);
      assertCurrent();
      await meshes.loadRole("followup", f2, signal);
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
    { role: "baseline", inputId: "t1Input", infoId: "t1FileInfo", dropZoneId: "t1DropZone", label: "baseline scan" },
    { role: "followup", inputId: "t2Input", infoId: "t2FileInfo", dropZoneId: "t2DropZone", label: "followup scan" },
  ],
  viewPreset: "occlusal",
  viewerOptions: {
    onHover: (hit) => {
      const run = ws.getRun();
      if (!hit || !run) return;
      const { alignedT2Mesh, signedDistances, validMask } = run.result;
      const t = hit.triangleIndex * 3;
      const i0 = alignedT2Mesh.indices[t];
      const i1 = alignedT2Mesh.indices[t + 1];
      const i2 = alignedT2Mesh.indices[t + 2];
      if (run.result.registration.unitRangeSuspicious) {
        $("location").textContent = "Signed deviation: withheld (check scan units)";
        return;
      }
      if (!validMask[i0] || !validMask[i1] || !validMask[i2]) {
        $("location").textContent = "Signed deviation: outside matched overlap";
        return;
      }
      const [w0, w1, w2] = hit.bary || [1, 0, 0];
      const d = w0 * signedDistances[i0] + w1 * signedDistances[i1] + w2 * signedDistances[i2];
      if (Number.isFinite(d)) {
        $("location").textContent = `Signed deviation: ${d >= 0 ? "+" : ""}${(d * 1000).toFixed(0)} µm (${d.toFixed(3)} mm)`;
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
  const t1 = meshes.states.baseline?.mesh;
  const t2 = meshes.states.followup?.mesh;
  const run = ws.getRun();
  if (run) {
    meshes.viewer.setPrimaryMesh(run.result.alignedT2Mesh, run.result.vertexColors);
    meshes.viewer.setSecondaryMesh($("showBaseline").checked ? t1 || null : null, null, 0.25);
  } else {
    meshes.viewer.setPrimaryMesh(t1 || t2 || null, null);
    meshes.viewer.setSecondaryMesh(t1 && t2 ? t2 : null, null, 0.3);
  }
  ws.setEmptyStateHidden(Boolean(t1 || t2));
}

ws.bindSettingsClearOnChange(
  ["referenceRegion", "trimFraction", "wearThresholdMm", "displayRangeMm"],
  refreshViewer,
);
$("showBaseline").addEventListener("change", refreshViewer);
ws.onDestroy(() => activeRunAbort?.abort());

async function runSuperimpose(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  const t1State = meshes.states.baseline;
  const t2State = meshes.states.followup;
  if (!t1State || !t2State || meshes.isLoading() || activeRunAbort) {
    throw new Error("Load both T1 baseline and T2 follow-up scans before registering.");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onParentAbort, { once: true });
  activeRunAbort = controller;
  updateRunButton();
  ws.progress.begin("Running trimmed 3D ICP…");
  try {
    const settings = readSuperimposeSettings(
      paramOverrides || ws.readFormValues([
        "referenceRegion",
        "trimFraction",
        "wearThresholdMm",
        "displayRangeMm",
      ]),
    );
    const result = await runInWorker(
      workerUrl,
      { t1Mesh: t1State.mesh, t2Mesh: t2State.mesh, settings },
      {
        signal: controller.signal,
        includeId: false,
        errorLabel: "Superimpose worker error",
        onProgress: (value) => ws.progress.setProgress(value),
      },
    );
    ws.setRun({ result });
    refreshViewer();
    const pngBytes = meshes.viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildIosSuperimposeReportJson(result, {
      baseline: { name: t1State.file.name, sha256: t1State.sha256 },
      followup: { name: t2State.file.name, sha256: t2State.sha256 },
    });
    const csvText = buildIosSuperimposeCsv(result);
    const { files } = buildDentalOutputs([
      { role: "heatmap", description: "Deviation heatmap (PNG)", filename: "ios-superimpose-heatmap.png", kind: "png", content: pngBytes },
      { role: "aligned", description: "Registered follow-up T2 (STL)", filename: "ios-superimpose-aligned-t2.stl", kind: "stl", content: result.alignedStlBytes },
      { role: "deviation", description: "Color-coded deviation mesh (PLY)", filename: "ios-superimpose-deviation.ply", kind: "binary", content: result.deviationPlyBytes },
      { role: "provenance", description: "Superimposition report (JSON)", filename: "ios-superimpose-report.json", kind: "json", content: reportPayload },
      { role: "metrics", description: "Registration & wear metrics (CSV)", filename: "ios-superimpose-metrics.csv", kind: "csv", content: csvText },
    ]);

    const wearLabel = result.wear.quantificationValid
      ? `Max loss ${result.wear.maxLossUm.toFixed(0)} µm`
      : result.registration.unitRangeSuspicious
        ? "Wear withheld (check scan units)"
        : "Wear withheld (check alignment)";
    const done = `Superimposition ready · RMS ${result.registration.trimmedRmsUm.toFixed(1)} µm · ${wearLabel}`;
    return ws.publishRun(
      { result },
      {
        files,
        provenance: reportPayload,
        renderReport: (el) => renderIosSuperimposeReport(el, result, t1State.file.name, t2State.file.name),
        statusMessage: done,
      },
    );
  } catch (err) {
    ws.progress.reset();
    ws.status(err.name === "AbortError" ? "Superimposition cancelled" : err.message, err.name !== "AbortError");
    throw err;
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
    if (activeRunAbort === controller) activeRunAbort = null;
    updateRunButton();
  }
}

$("runButton").addEventListener("click", () => {
  if (meshes.allLoaded() && !meshes.isLoading() && !activeRunAbort) {
    void runSuperimpose().catch(() => {});
  }
});

ws.registerAutomation({
  superimpose: async ({ inputs, parameters = {}, signal }) => {
    await meshes.loadRole("baseline", inputs.baseline[0], signal);
    await meshes.loadRole("followup", inputs.followup[0], signal);
    return runSuperimpose(parameters, signal);
  },
});

export default ws.exports();
