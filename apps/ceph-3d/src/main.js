// Ceph 3D: 3D CBCT cephalometry, Swennen anatomical frame, bilateral symmetry & cants.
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
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  computeSliceTransform,
  decodeNiftiVolume,
  encodeRgbaToPng,
  extractOrthoSlice,
  generateCeph3dPhantom,
  sha256Hex,
  sliceToRgba,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core";
import { APP, isVerifiedCeph3dPhantom, LANDMARK_DEFS } from "./config.js";
import { buildCeph3dCsv, buildCeph3dReportJson, computeCeph3dAnalysis } from "./core/ceph3d.js";
import { renderCeph3dReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "3D CBCT cephalometry & symmetry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let viewMode = "mpr";
const toolbar = createViewerToolbar({
  views: [
    { active: true, id: "mpr", label: "MPR View" },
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
  onView: () => {
    viewMode = "report";
    toolbar.setActive("report");
    updateViewMode();
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

let volState = null;
let landmarks = {};
let landmarkSource = "user-placed";
let lastRun = null;
let loading = null;
let loadSeq = 0;
let lastSliceTransform = null;
let lastSliceInfo = null;

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function populateLandmarkSelect() {
  const sel = $("activeLandmark");
  const prev = sel.value;
  sel.replaceChildren();
  for (const def of LANDMARK_DEFS) {
    const opt = document.createElement("option");
    opt.value = def.id;
    const placed = Boolean(landmarks[def.id]);
    opt.textContent = `${def.id} — ${def.label}${placed ? " ✓" : ""}`;
    sel.append(opt);
  }
  if (prev && LANDMARK_DEFS.some((d) => d.id === prev)) sel.value = prev;
}

function renderSliceCanvas() {
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(320, Math.round(rect.width || canvas.width || 640));
  const h = Math.max(240, Math.round(rect.height || canvas.height || 480));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.fillStyle = "#11161d";
  ctx.fillRect(0, 0, w, h);
  if (!volState) return;

  const plane = $("activePlane").value;
  const idx = Number($("sliceSlider").value);
  const slice = extractOrthoSlice(volState.vol, plane, idx);
  const rgba = sliceToRgba(slice.data, slice.width, slice.height, {
    windowWidth: 2600,
    windowCenter: 450,
  });
  const off = new OffscreenCanvas(slice.width, slice.height);
  off.getContext("2d").putImageData(new ImageData(rgba, slice.width, slice.height), 0, 0);

  const transform = computeSliceTransform(w, h, slice.width, slice.height, {
    spacingX: slice.spacingX,
    spacingY: slice.spacingY,
  });
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, transform.ox, transform.oy, transform.drawW, transform.drawH);
  lastSliceTransform = transform;
  lastSliceInfo = { plane, idx, slice };

  // Draw landmarks near this slice
  const activeId = $("activeLandmark").value;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  for (const [id, pt] of Object.entries(landmarks)) {
    const vox = worldToVoxel(volState.vol.invAffine, pt[0], pt[1], pt[2]);
    let col = 0;
    let row = 0;
    let sliceDist = 0;
    if (plane === "axial") {
      col = vox[0]; row = volState.vol.dims[1] - 1 - vox[1]; sliceDist = Math.abs(vox[2] - idx);
    } else if (plane === "coronal") {
      col = vox[0]; row = volState.vol.dims[2] - 1 - vox[2]; sliceDist = Math.abs(vox[1] - idx);
    } else {
      col = vox[1]; row = volState.vol.dims[2] - 1 - vox[2]; sliceDist = Math.abs(vox[0] - idx);
    }
    if (sliceDist > 6) continue;
    const [cx, cy] = transform.toCanvas(col, row);
    ctx.beginPath();
    ctx.arc(cx, cy, id === activeId ? 5 : 3.5, 0, Math.PI * 2);
    ctx.fillStyle = id === activeId ? "#facc15" : "#22c55e";
    ctx.fill();
    ctx.fillStyle = "#f8fafc";
    ctx.fillText(id, cx + 6, cy - 3);
  }
}

function updateSliderForPlane() {
  if (!volState) return;
  const plane = $("activePlane").value;
  const maxIdx = plane === "axial"
    ? volState.vol.dims[2] - 1
    : (plane === "coronal" ? volState.vol.dims[1] - 1 : volState.vol.dims[0] - 1);
  $("sliceSlider").max = String(Math.max(0, maxIdx));
  const mid = Math.floor(maxIdx / 2);
  $("sliceSlider").value = String(mid);
  $("sliceValue").textContent = `${mid} / ${maxIdx}`;
}

function updateViewMode() {
  const showReport = viewMode === "report" && Boolean(lastRun);
  $("canvas").hidden = showReport;
  $("report").hidden = !showReport;
  if (!showReport) {
    $("emptyState").hidden = Boolean(volState);
    renderSliceCanvas();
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
    viewMode = "mpr";
    toolbar.setActive("mpr");
    updateViewMode();
  }
}

function emitNdFiles(files, cancelPending = false) {
  $("cbctInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: { files: files || [], ...(cancelPending ? { cancelPending: true } : {}) },
    }),
  );
}

async function loadCbctFiles(rawFiles, signal) {
  const seq = ++loadSeq;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  $("runButton").disabled = true;
  progress.begin("Loading dental CBCT…");
  status("Loading dental CBCT…");
  try {
    const fileList = Array.from(rawFiles || []);
    if (!fileList.length) throw new Error("Choose a dental CBCT NIfTI (.nii/.nii.gz) or DICOM series.");
    const series = await readImageFiles(fileList, {
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;
    if (!series.length) throw new Error("No readable NIfTI or DICOM volume found.");
    const primaryFile = series[0];
    assertNiftiFileSize(primaryFile);
    const bytes = new Uint8Array(await primaryFile.arrayBuffer());
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;
    const vol = await decodeNiftiVolume(bytes, { signal: controller.signal });
    const digest = await sha256Hex(bytes);
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;

    const verified = isVerifiedCeph3dPhantom(primaryFile.name, digest);
    const skull = examples.find(({ files, automation }) =>
      Boolean(automation?.parameters?.landmarksJson)
      && primaryFile.name === files[0].name
      && digest === files[0].sha256
    );
    const noMandible = skull?.id === "halle-skull-bone";
    volState = { file: primaryFile, vol, sha256: digest, verified, skull };
    landmarks = verified ? structuredClone((await generateCeph3dPhantom()).landmarks) : {};
    landmarkSource = verified ? "example-reference" : "user-placed";
    if (skull) {
      landmarks = JSON.parse(skull.automation.parameters.landmarksJson);
      landmarkSource = "example-estimated";
    }

    $("cbctFileInfo").hidden = false;
    $("cbctFileInfo").textContent = `${primaryFile.name} (${vol.dims.join("×")})`;
    if (skull) $("cbctFileInfo").textContent += noMandible ? " · estimated guides · no mandible" : " · estimated guides";
    $("cbctDropZone").classList.add("has-files");
    emitNdFiles(fileList);

    clearRunOutput();
    populateLandmarkSelect();
    updateSliderForPlane();
    $("emptyState").hidden = true;
    renderSliceCanvas();
    progress.setProgress(0);
    if (skull) {
      status(
        noMandible
          ? "Review the estimated cranial guides. The specimen has no mandible."
          : "Review the estimated 3D cephalometric guides.",
      );
    } else status(
      verified
        ? `${primaryFile.name} loaded with verified example 3D landmarks`
        : `${primaryFile.name} loaded — click MPR slices to place 3D landmarks`,
    );
  } catch (err) {
    emitNdFiles(volState ? [volState.file] : [], true);
    progress.reset();
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    $("runButton").disabled = !volState;
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function importFiles(filesPromise) {
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((files) => loadCbctFiles(files))
    .catch((err) => status(err.name === "AbortError" ? "Loading cancelled" : err.message, err.name !== "AbortError"));
}

$("cbctInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importFiles(files);
});
bindFileDrop($("cbctDropZone"), (files) => importFiles(files));

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      await loadCbctFiles(files, signal);
      assertCurrent();
    } catch (err) {
      progress.reset();
      throw err;
    }
  },
});
$("exampleControl").append(exampleControl);

$("activePlane").addEventListener("change", () => {
  updateSliderForPlane();
  renderSliceCanvas();
});
$("sliceSlider").addEventListener("input", () => {
  $("sliceValue").textContent = `${$("sliceSlider").value} / ${$("sliceSlider").max}`;
  renderSliceCanvas();
});
$("activeLandmark").addEventListener("change", renderSliceCanvas);

$("canvas").addEventListener("click", (e) => {
  if (!volState || !lastSliceTransform || !lastSliceInfo) return;
  const rect = $("canvas").getBoundingClientRect();
  const cx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * $("canvas").width;
  const cy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * $("canvas").height;
  const [col, row] = lastSliceTransform.toSlice(cx, cy);
  const { plane, idx, slice } = lastSliceInfo;
  if (col < 0 || row < 0 || col >= slice.width || row >= slice.height) return;
  let vi = 0; let vj = 0; let vk = 0;
  if (plane === "axial") {
    vi = col; vj = volState.vol.dims[1] - 1 - row; vk = idx;
  } else if (plane === "coronal") {
    vi = col; vj = idx; vk = volState.vol.dims[2] - 1 - row;
  } else {
    vi = idx; vj = col; vk = volState.vol.dims[2] - 1 - row;
  }
  const ras = voxelToWorld(volState.vol.affine, vi, vj, vk).map((v) => Number(v.toFixed(2)));
  const id = $("activeLandmark").value;
  landmarks[id] = ras;
  landmarkSource = volState.verified || volState.skull ? "example-modified" : "user-placed";
  clearRunOutput();
  populateLandmarkSelect();
  renderSliceCanvas();
  $("location").textContent = `Placed ${id} at RAS (${ras.join(", ")}) mm`;
});

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
};

function runAnalysis(signal) {
  signal?.throwIfAborted();
  if (!volState || loading) throw new Error("Load a dental CBCT volume before computing.");
  progress.begin("Computing 3D cephalometry…");
  try {
    const result = computeCeph3dAnalysis({
      volumeMeta: { dims: volState.vol.dims, spacing: volState.vol.spacing },
      landmarks,
      isVerifiedPhantom: volState.verified,
      landmarkSource,
    });
    renderSliceCanvas();
    const ctx = $("canvas").getContext("2d");
    const imgData = ctx.getImageData(0, 0, $("canvas").width, $("canvas").height);
    const pngBytes = encodeRgbaToPng(imgData.data, $("canvas").width, $("canvas").height);
    const reportPayload = buildCeph3dReportJson(result, {
      cbct: { name: volState.file.name, sha256: volState.sha256 },
    });
    const csvText = buildCeph3dCsv(result);
    const files = {
      snapshot: {
        description: "3D CBCT cephalometry MPR view (PNG)",
        file: new File([pngBytes], "ceph-3d-view.png", { type: "image/png" }),
      },
      provenance: {
        description: "3D cephalometry report (JSON)",
        file: new File([JSON.stringify(reportPayload, null, 2)], "ceph-3d-report.json", { type: "application/json" }),
      },
      metrics: {
        description: "3D cephalometry metrics (CSV)",
        file: new File([csvText], "ceph-3d-metrics.csv", { type: "text/csv" }),
      },
    };
    lastRun = { result, files };
    renderCeph3dReport($("report"), result, volState.file.name);
    results.render(files);
    $("outputSection").open = true;

    const done = result.sagittal.anbDeg !== null
      ? `Ceph 3D ready · ANB ${result.sagittal.anbDeg.toFixed(1)}° · Menton ${result.asymmetry.mentonDeviationMm ?? "—"} mm`
      : `Ceph 3D ready · ${result.provenanceStatus.placedCount} landmarks placed`;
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
  if (volState && !loading) {
    try { runAnalysis(); } catch { /* reported */ }
  }
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadCbctFiles(imageFiles(inputs, inputDetails, { image: "cbct" }), signal);
      if (parameters.landmarksJson) {
        const parsed = JSON.parse(parameters.landmarksJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("landmarksJson must be a JSON object mapping landmark IDs to [x, y, z] arrays.");
        }
        const allowedIds = new Set(LANDMARK_DEFS.map((d) => d.id));
        const validated = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (!allowedIds.has(k)) {
            throw new Error(`Unrecognized 3D cephalometric landmark key "${k}".`);
          }
          if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) {
            throw new Error(`Landmark "${k}" must be a finite [x, y, z] RAS mm coordinate array.`);
          }
          validated[k] = [v[0], v[1], v[2]];
        }
        if (Object.keys(validated).length > 0) {
          landmarks = volState.verified ? { ...landmarks, ...validated } : validated;
          const preset = volState.skull?.automation.parameters.landmarksJson;
          landmarkSource = preset === parameters.landmarksJson ? "example-estimated"
            : volState.verified ? "example-modified" : "user-placed";
        }
        populateLandmarkSelect();
        renderSliceCanvas();
      }
      return runAnalysis(signal);
    },
  },
});

populateLandmarkSelect();
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
