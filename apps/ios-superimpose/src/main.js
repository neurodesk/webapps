// IOS Superimpose: longitudinal T1/T2 3D intraoral scan trimmed-ICP registration & wear mapper.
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
import { APP, readSuperimposeSettings } from "./config.js";
import { buildIosSuperimposeCsv, buildIosSuperimposeReportJson } from "./core/iosSuperimpose.js";
import { renderIosSuperimposeReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Longitudinal 3D IOS registration & wear",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let viewMode = "heatmap";
const toolbar = createViewerToolbar({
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
    viewMode = (stage === "heatmap" || stage === "aligned" || stage === "deviation") ? "3d" : "report";
    toolbar.setActive(viewMode);
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let t1State = null;
let t2State = null;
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
    if (rej) rej(new DOMException("Superimposition cancelled", "AbortError"));
  }
}

const viewer = createMeshViewer($("canvas"), {
  onHover: (hit) => {
    if (!hit || !lastRun) return;
    const { alignedT2Mesh, signedDistances, validMask } = lastRun.result;
    const t = hit.triangleIndex * 3;
    const i0 = alignedT2Mesh.indices[t];
    const i1 = alignedT2Mesh.indices[t + 1];
    const i2 = alignedT2Mesh.indices[t + 2];
    if (lastRun.result.registration.unitRangeSuspicious) {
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
});

function updateViewMode() {
  const showReport = viewMode === "report" && Boolean(lastRun);
  $("canvas").hidden = showReport;
  $("report").hidden = !showReport;
  if (!showReport) {
    $("emptyState").hidden = Boolean(t1State || t2State);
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
  if (lastRun) {
    viewer.setPrimaryMesh(lastRun.result.alignedT2Mesh, lastRun.result.vertexColors);
    viewer.setSecondaryMesh($("showBaseline").checked ? t1State?.mesh : null, null, 0.25);
  } else {
    viewer.setPrimaryMesh(t1State?.mesh || t2State?.mesh || null, null);
    viewer.setSecondaryMesh(t1State && t2State ? t2State.mesh : null, null, 0.3);
  }
  $("emptyState").hidden = Boolean(t1State || t2State);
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
  cancelActiveWorker();
  const seq = ++loadSeq;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  $("runButton").disabled = true;
  progress.begin(`Loading ${role} scan…`);
  status(`Loading ${role} scan…`);
  try {
    if (!file || !file.size) throw new Error(`Choose a nonempty ${role} STL, PLY, or OBJ scan.`);
    const buf = await file.arrayBuffer();
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;
    const bytes = new Uint8Array(buf);
    const mesh = decodeMeshBytes(bytes, file.name);
    const digest = await sha256Hex(bytes);
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;

    const next = { file, mesh, sha256: digest };
    if (role === "baseline") {
      t1State = next;
      $("t1FileInfo").hidden = false;
      $("t1FileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("t1DropZone").classList.add("has-files");
      emitNdFiles($("t1Input"), file);
    } else {
      t2State = next;
      $("t2FileInfo").hidden = false;
      $("t2FileInfo").textContent = `${file.name} (${mesh.triangleCount.toLocaleString()} tris)`;
      $("t2DropZone").classList.add("has-files");
      emitNdFiles($("t2Input"), file);
    }
    clearRunOutput();
    refreshViewer();
    progress.setProgress(0);
    status(`${file.name} loaded`);
  } catch (err) {
    const inputEl = role === "baseline" ? $("t1Input") : $("t2Input");
    const prev = role === "baseline" ? t1State : t2State;
    emitNdFiles(inputEl, prev?.file ?? null, true);
    progress.reset();
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    $("runButton").disabled = !(t1State && t2State);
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

$("t1Input").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRole("baseline", files);
});
$("t2Input").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importRole("followup", files);
});
bindFileDrop($("t1DropZone"), (files) => importRole("baseline", files));
bindFileDrop($("t2DropZone"), (files) => importRole("followup", files));

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      const f1 = files.find((f) => f.name.includes("t1")) || files[0];
      const f2 = files.find((f) => f.name.includes("t2")) || files[1];
      await loadRole("baseline", f1, signal);
      assertCurrent();
      await loadRole("followup", f2, signal);
      assertCurrent();
    } catch (err) {
      progress.reset();
      throw err;
    }
  },
});
$("exampleControl").append(exampleControl);

for (const id of ["referenceRegion", "trimFraction", "wearThresholdMm", "displayRangeMm"]) {
  $(id).addEventListener("change", clearRunOutput);
}
$("showBaseline").addEventListener("change", refreshViewer);
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  cancelActiveWorker();
};

function runSuperimposeWorker(t1Mesh, t2Mesh, settings, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Superimposition cancelled", "AbortError"));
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
      reject(new Error(err.message || "Superimpose worker error"));
    };
    worker.postMessage({ t1Mesh, t2Mesh, settings });
  });
}

async function runSuperimpose(paramOverrides = null, signal = null) {
  signal?.throwIfAborted();
  if (!t1State || !t2State || loading || activeWorker) {
    throw new Error("Load both T1 baseline and T2 follow-up scans before registering.");
  }
  $("runButton").disabled = true;
  progress.begin("Running trimmed 3D ICP…");
  try {
    const settings = readSuperimposeSettings(
      paramOverrides || {
        referenceRegion: $("referenceRegion").value,
        trimFraction: $("trimFraction").value,
        wearThresholdMm: $("wearThresholdMm").value,
        displayRangeMm: $("displayRangeMm").value,
      },
    );
    const result = await runSuperimposeWorker(t1State.mesh, t2State.mesh, settings, signal);
    lastRun = { result };
    refreshViewer();
    const pngBytes = viewer.exportPngBytes({ width: 800, height: 600 });
    const reportPayload = buildIosSuperimposeReportJson(result, {
      baseline: { name: t1State.file.name, sha256: t1State.sha256 },
      followup: { name: t2State.file.name, sha256: t2State.sha256 },
    });
    const csvText = buildIosSuperimposeCsv(result);

    const files = {
      heatmap: {
        description: "Deviation heatmap (PNG)",
        file: new File([pngBytes], "ios-superimpose-heatmap.png", { type: "image/png" }),
      },
      aligned: {
        description: "Registered follow-up T2 (STL)",
        file: new File([result.alignedStlBytes], "ios-superimpose-aligned-t2.stl", { type: "model/stl" }),
      },
      deviation: {
        description: "Color-coded deviation mesh (PLY)",
        file: new File([result.deviationPlyBytes], "ios-superimpose-deviation.ply", {
          type: "application/octet-stream",
        }),
      },
      provenance: {
        description: "Superimposition report (JSON)",
        file: new File([JSON.stringify(reportPayload, null, 2)], "ios-superimpose-report.json", {
          type: "application/json",
        }),
      },
      metrics: {
        description: "Registration & wear metrics (CSV)",
        file: new File([csvText], "ios-superimpose-metrics.csv", { type: "text/csv" }),
      },
    };
    renderIosSuperimposeReport($("report"), result, t1State.file.name, t2State.file.name);
    results.render(files);
    $("outputSection").open = true;

    const wearLabel = result.wear.quantificationValid
      ? `Max loss ${result.wear.maxLossUm.toFixed(0)} µm`
      : result.registration.unitRangeSuspicious
        ? "Wear withheld (check scan units)"
        : "Wear withheld (check alignment)";
    const done = `Superimposition ready · RMS ${result.registration.trimmedRmsUm.toFixed(1)} µm · ${wearLabel}`;
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance: reportPayload,
    };
  } catch (err) {
    progress.reset();
    status(err.name === "AbortError" ? "Superimposition cancelled" : err.message, err.name !== "AbortError");
    throw err;
  } finally {
    $("runButton").disabled = !(t1State && t2State);
  }
}

$("runButton").addEventListener("click", () => {
  if (t1State && t2State && !loading && !activeWorker) {
    void runSuperimpose().catch(() => {});
  }
});

registerAppAutomation({
  app: APP.id,
  operations: {
    superimpose: async ({ inputs, parameters = {}, signal }) => {
      await loadRole("baseline", inputs.baseline[0], signal);
      await loadRole("followup", inputs.followup[0], signal);
      return runSuperimpose(parameters, signal);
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
