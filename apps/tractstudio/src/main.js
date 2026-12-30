// TractStudio — Browser-native Neurodesk webapp for interactive visualization,
// non-destructive refinement, geometric quality control, and tractometry.

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./styles.css";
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
import { downloadBlob, downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { readNiftiVolumeAsync } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  createNiivueAdapter,
  registerAppAutomation,
  registerViewer,
} from "@neurodesk/webapp-components/automation";
import { SLICE_TYPE } from "@niivue/niivue";

import {
  APP,
  BUNDLE_PALETTE,
  COLOR_MODE,
  EDIT_TOOL,
  LASSO_MODE,
  REVIEW_STATE,
  REVIEW_STATE_NAME,
} from "./config.js";
import examples from "../examples.json";
import {
  assessSpatialAlignment,
  computeVolumeBounds,
  identity4,
  lpsToRasMatrix,
  multiply4,
  translationMatrix,
} from "./coordinates/affine.js";
import {
  computeVisibilityMask,
  createBundle,
  createTractogram,
  extractSubsetData,
  getSelectedIndices,
  getSubsetIndices,
  getUnselectedVisibleIndices,
  invertSelectionMask,
  stripTractExtension,
  summarizeReviewStates,
} from "./tractogram/model.js";
import {
  generateSyntheticNifti,
  generateSyntheticTractogram,
} from "./tractogram/synthetic.js";
import {
  detectFileKind,
  parseTractogramBytes,
  serializeTractogram,
  sha256Hex,
} from "./io/detect.js";
import { writeTck } from "./io/tck.js";
import { buildTrkHeader } from "./io/trk.js";
import { resolveTrxReferenceGrid } from "./io/trx.js";
import { SegmentSpatialIndex } from "./geometry/spatial-index.js";
import { computeAllStreamlineMetrics, computeStreamlineMetrics } from "./geometry/metrics.js";
import { streamlineIntersectsSlab } from "./geometry/slab.js";
import { pickStreamlineAtCanvasPoint, rayAtDepthPlane } from "./selection/picking.js";
import { selectStreamlinesInSphere } from "./selection/brush.js";
import { selectStreamlinesInLasso } from "./selection/lasso.js";
import { evaluateRoiRules, prepareMaskRoi } from "./selection/roi.js";
import { EditHistory, replayEditHistory } from "./editing/history.js";
import { runQuickBundles } from "./clustering/quickbundles.js";
import {
  computeBundleStatistics,
  formatAlongTractCsv,
  sampleScalarAlongTract,
} from "./tractometry/quantify.js";
import { CAMERA_PRESETS, TractViewerBridge } from "./viewer/niivue-bridge.js";
import { InteractionOverlay } from "./viewer/overlay-canvas.js";
import {
  clearDerivedTractPanels,
  renderAlongTractProfileSvg,
  renderLengthHistogramSvg,
} from "./ui/charts.js";

const $ = (id) => document.getElementById(id);

// 1. Shell, viewer chrome, console, and status footer.
const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Interactive diffusion MRI tractogram visualization, refinement, QC, and tractometry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

let slabSyncTimer = null;
let lastOrbitFocusMM = null;

const bridge = new TractViewerBridge("gl1", {
  onLocationChange: (detail) => {
    if (detail?.mm) {
      const mm = [detail.mm[0], detail.mm[1], detail.mm[2]];
      state.crosshairMM = mm;
      if (bridge.displayOpts.lockOrbitToCrosshair) {
        const changed =
          !lastOrbitFocusMM ||
          Math.abs(mm[0] - lastOrbitFocusMM[0]) > 1e-3 ||
          Math.abs(mm[1] - lastOrbitFocusMM[1]) > 1e-3 ||
          Math.abs(mm[2] - lastOrbitFocusMM[2]) > 1e-3;
        if (changed) {
          lastOrbitFocusMM = mm;
          bridge.setOrbitFocus(true, mm);
        }
      }
      if (bridge.displayOpts.slabEnabled && state.tractogram) {
        const nextCenter = mm[bridge.displayOpts.slabAxis];
        if (Math.abs(nextCenter - bridge.displayOpts.slabCenterMm) > 0.05) {
          bridge.displayOpts.slabCenterMm = nextCenter;
          clearTimeout(slabSyncTimer);
          slabSyncTimer = setTimeout(() => {
            if (state.tractogram && bridge.displayOpts.slabEnabled) {
              void bridge.syncTractogram(state.tractogram, state.metrics);
            }
          }, 60);
        }
      }
    }
    if (detail?.string) $("location").textContent = detail.string;
  },
});

const toolbar = createViewerToolbar({
  contrast: bridge.viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: true,
  views: [
    { id: "hero3d", label: "3D + Slices" },
    { id: "render", label: "3D", active: true },
    { id: "multiplanar", label: "3-Plane" },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
  ].map((view) => ({
    ...view,
    onClick: () => {
      bridge.setLayout(view.id);
      toolbar.setActive(view.id);
    },
  })),
  onScreenshot: () => {
    if (bridge.ready) void bridge.viewer.saveBitmap("tractstudio-view.png");
  },
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog({ id: "infoDialog" });
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

const overlay = new InteractionOverlay($("interactionOverlay"), $("gl1"));

const results = createResultList({
  element: $("resultList"),
  onView: (_stage, item) => status(`${item.file.name} · ${item.description}`),
  onDownload: (_stage, item) => downloadFile(item.file),
});

// 2. Shared session state across all four workspaces (Visualize, Edit, QC, Quantify).
const state = {
  tractogram: null,
  spatialIndex: null,
  metrics: null,
  history: null,
  volumes: [], // { id, name, file, parsed: { data, dims, affine }, bounds }
  rois: [],
  clusters: [],
  activeWorkspace: "visualize",
  activeTool: EDIT_TOOL.NAVIGATE,
  crosshairMM: [0, 0, 0],
  brushAnchorMM: [0, 0, 0],
  brushDepthOffsetMm: 0,
  brushRadiusMm: 8,
  lastPickedId: null,
  lastScalarResult: null, // { original, refined, volumeName }
  loadingController: null,
  nextRoiUid: 1,
};

function status(message, error = false) {
  const short = message.length <= 90 ? message : `${message.slice(0, 88).trimEnd()}…`;
  $("statusText").textContent = short;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function getVisibilityMask({ includeRejected = false, applySlab = true } = {}) {
  const t = state.tractogram;
  if (!t) return null;
  const mask = computeVisibilityMask(t, {
    showRejected: bridge.displayOpts.showRejected || includeRejected,
    showUncertain: bridge.displayOpts.showUncertain,
  });
  if (applySlab && bridge.displayOpts.slabEnabled) {
    const slab = {
      axis: bridge.displayOpts.slabAxis,
      centerMm: bridge.displayOpts.slabCenterMm,
      thicknessMm: bridge.displayOpts.slabThicknessMm,
    };
    const { vertices, offsets, streamlineCount } = t;
    for (let s = 0; s < streamlineCount; s += 1) {
      if (mask[s] && !streamlineIntersectsSlab(vertices, offsets[s], offsets[s + 1], slab)) {
        mask[s] = 0;
      }
    }
  }
  return mask;
}

function rebuildSpatialIndex() {
  if (!state.tractogram) {
    state.spatialIndex = null;
    return;
  }
  state.spatialIndex = new SegmentSpatialIndex(
    state.tractogram.vertices,
    state.tractogram.offsets,
    state.tractogram.bounds,
  );
}

// 3. Workspace tab switching (zero file reloading or visualization rebuild).
function setWorkspace(name) {
  state.activeWorkspace = name;
  for (const btn of document.querySelectorAll("[data-workspace]")) {
    const active = btn.dataset.workspace === name;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const sec of document.querySelectorAll("details[data-pane]")) {
    sec.hidden = sec.dataset.pane !== name;
  }
  if (name === "quantify") refreshQuantifyPanel();
}

for (const btn of document.querySelectorAll("[data-workspace]")) {
  btn.addEventListener("click", () => setWorkspace(btn.dataset.workspace));
}

// 4. Tool switching (Navigate / Pick / Brush / Lasso).
function setEditTool(tool) {
  state.activeTool = tool;
  $("editToolSelect").value = tool;
  $("brushControlsField").hidden = tool !== EDIT_TOOL.BRUSH;
  $("lassoControlsField").hidden = tool !== EDIT_TOOL.LASSO;
  for (const btn of document.querySelectorAll("#editStrip [data-tool]")) {
    const active = btn.dataset.tool === tool;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  // Pick listens directly on #gl1 so dragging still orbits smoothly; Brush & Lasso capture drag on overlay.
  overlay.setInteractive(tool === EDIT_TOOL.BRUSH || tool === EDIT_TOOL.LASSO);
  if (tool !== EDIT_TOOL.BRUSH) {
    bridge.updateBrushSphere(null, 0, false);
    overlay.setBrushMarker(null);
  }
  if (tool !== EDIT_TOOL.LASSO) overlay.setLassoPoints([]);
  updateSelectionSummaryUi();
}

$("editToolSelect").addEventListener("change", (e) => setEditTool(e.target.value));
for (const btn of document.querySelectorAll("#editStrip [data-tool]")) {
  btn.addEventListener("click", () => {
    setEditTool(btn.dataset.tool);
    if (btn.dataset.tool !== EDIT_TOOL.NAVIGATE && state.activeWorkspace !== "edit") {
      setWorkspace("edit");
    }
  });
}

// 5. UI refresh helpers.
function updateAlignmentBanner() {
  const banner = $("alignmentWarning");
  if (!state.tractogram || state.volumes.length === 0) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  const check = assessSpatialAlignment(state.tractogram.bounds, state.volumes[0].bounds);
  if (check.warning) {
    banner.hidden = false;
    banner.textContent = check.warning;
    log.log(`Spatial alignment warning (${check.status}): ${check.warning}`, "warning");
  } else {
    banner.hidden = true;
    banner.textContent = "";
  }
}

function updateControlsAvailability() {
  const hasTract = Boolean(state.tractogram);
  const hasVol = state.volumes.length > 0;
  const selCount = hasTract ? getSelectedIndices(state.tractogram).length : 0;
  const stats = hasTract ? summarizeReviewStates(state.tractogram) : null;
  const canUndo = Boolean(state.history?.canUndo);
  const canRedo = Boolean(state.history?.canRedo);

  $("runButton").disabled = !hasTract || Boolean(state.loadingController);
  $("exportHistoryBtn").disabled = !hasTract;
  $("applyTranslateBtn").disabled = !hasTract;
  $("flipLpsBtn").disabled = !hasTract;
  $("resetTransformBtn").disabled = !hasTract;
  $("extractBundleBtn").disabled = !hasTract || selCount === 0;
  $("showAllBundlesBtn").disabled = !hasTract;

  $("acceptSelBtn").disabled = !hasTract || selCount === 0;
  $("rejectSelBtn").disabled = !hasTract || selCount === 0;
  $("uncertainSelBtn").disabled = !hasTract || selCount === 0;
  $("restoreSelBtn").disabled = !hasTract || selCount === 0;
  $("invertSelBtn").disabled = !hasTract;
  $("keepOnlySelBtn").disabled = !hasTract || selCount === 0;
  $("clearSelBtn").disabled = !hasTract || selCount === 0;
  $("restoreAllBtn").disabled = !hasTract || (stats?.rejected ?? 0) === 0;
  $("undoBtn").disabled = !canUndo;
  $("redoBtn").disabled = !canRedo;

  $("quickInvertBtn").disabled = !hasTract;
  $("quickKeepOnlyBtn").disabled = !hasTract || selCount === 0;
  $("quickAcceptBtn").disabled = !hasTract || selCount === 0;
  $("quickRejectBtn").disabled = !hasTract || selCount === 0;
  $("quickRestoreBtn").disabled = !hasTract || selCount === 0;
  $("quickUndoBtn").disabled = !canUndo;
  $("quickRedoBtn").disabled = !canRedo;

  $("addSphereRoiBtn").disabled = !hasTract;
  $("addBoxRoiBtn").disabled = !hasTract;
  $("applyRoiSelectBtn").disabled = !hasTract || state.rois.length === 0;
  $("clearRoisBtn").disabled = state.rois.length === 0;

  $("qcFlagBtn").disabled = !hasTract;
  $("qcRejectFlaggedBtn").disabled = !hasTract;
  $("runClusterBtn").disabled = !hasTract;
  $("selectSmallClustersBtn").disabled = !hasTract || state.clusters.length === 0;

  $("sampleScalarBtn").disabled = !hasTract || !hasVol;
  $("exportProfileCsvBtn").disabled = !state.lastScalarResult;
  const voxelInput = $("quantVoxelRes");
  voxelInput.disabled = hasVol;
  voxelInput.title = hasVol
    ? "Using the loaded MRI voxel grid; isotropic grid resolution applies when no MRI is loaded."
    : "Isotropic grid spacing (mm) for occupied bundle volume.";
}

function updateSelectionSummaryUi() {
  const t = state.tractogram;
  if (!t) {
    $("reviewSummary").textContent = "";
    $("selectionInfo").textContent = "";
    $("pickedDetails").hidden = true;
    updateControlsAvailability();
    return;
  }
  const s = summarizeReviewStates(t);
  $("reviewSummary").textContent =
    `Retained ${s.retained}/${s.total} · Selected ${s.selected} · Accepted ${s.accepted} · Rejected ${s.rejected} · Uncertain ${s.uncertain}`;
  $("selectionInfo").textContent =
    `Tool: ${state.activeTool} · Sel: ${s.selected} · Kept: ${s.retained}/${s.total}`;

  // Show detailed geometry card when exactly one streamline is selected.
  const selectedIds = getSelectedIndices(t);
  const detailsHost = $("pickedDetails");
  if (selectedIds.length === 1) {
    const id = selectedIds[0];
    const m = computeStreamlineMetrics(t.vertices, t.offsets[id], t.offsets[id + 1]);
    const stName = REVIEW_STATE_NAME[t.reviewState[id]] ?? "unreviewed";
    detailsHost.hidden = false;
    detailsHost.innerHTML = [
      ["Streamline ID", `#${id}`],
      ["State", stName],
      ["Length", `${m.lengthMm.toFixed(1)} mm`],
      ["Vertices", `${m.vertexCount}`],
      ["Max turn", `${m.maxTurningAngleDeg.toFixed(1)}°`],
      ["Tortuosity", Number.isFinite(m.tortuosity) ? m.tortuosity.toFixed(2) : "∞"],
    ]
      .map(
        ([k, v]) =>
          `<div class="ts-stat-cell"><span class="ts-stat-label">${k}</span><span class="ts-stat-value">${v}</span></div>`,
      )
      .join("");
  } else {
    detailsHost.hidden = true;
    detailsHost.innerHTML = "";
  }
  updateControlsAvailability();
}

function populateScalarOptions() {
  const sel = $("scalarKeySelect");
  sel.innerHTML = "";
  const t = state.tractogram;
  if (!t) return;
  for (const key of Object.keys(t.dpv)) {
    sel.add(new Option(`Vertex: ${key}`, `dpv:${key}`));
  }
  for (const key of Object.keys(t.dps)) {
    sel.add(new Option(`Streamline: ${key}`, `dps:${key}`));
  }
  const availableValues = Array.from(sel.options, (opt) => opt.value);
  if (availableValues.length > 0 && !availableValues.includes(bridge.displayOpts.scalarKey)) {
    bridge.displayOpts.scalarKey = availableValues[0];
  } else if (availableValues.length === 0) {
    bridge.displayOpts.scalarKey = "";
  }
  sel.value = bridge.displayOpts.scalarKey;
}

function populateVolumeOptions() {
  const sel = $("quantVolumeSelect");
  sel.innerHTML = "";
  if (state.volumes.length === 0) {
    sel.add(new Option("No MRI loaded", ""));
    return;
  }
  for (const vol of state.volumes) {
    sel.add(new Option(vol.name, vol.id));
  }
}

function renderBundleList() {
  const host = $("bundleList");
  host.innerHTML = "";
  const t = state.tractogram;
  if (!t) return;
  for (const bundle of t.bundles) {
    const row = document.createElement("div");
    row.className = "ts-item-row";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = bundle.visible;
    chk.ariaLabel = `Show ${bundle.name}`;
    chk.onchange = async () => {
      bundle.visible = chk.checked;
      await bridge.syncTractogram(state.tractogram, state.metrics);
      updateSelectionSummaryUi();
    };

    const nameEl = document.createElement("span");
    nameEl.className = "ts-item-name";
    nameEl.textContent = bundle.name;
    nameEl.title = bundle.name;

    const meta = document.createElement("span");
    meta.className = "ts-item-meta";
    meta.textContent = `${bundle.indices.length}`;

    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    renameBtn.textContent = "Edit";
    renameBtn.title = `Rename ${bundle.name}`;
    renameBtn.onclick = () => {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "ts-item-name";
      input.value = bundle.name;
      input.ariaLabel = `Rename ${bundle.name}`;
      let settled = false;
      const finish = (commit) => {
        if (settled) return;
        settled = true;
        if (commit) {
          const next = input.value.trim();
          if (next) bundle.name = next;
        }
        renderBundleList();
      };
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          finish(true);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          finish(false);
        }
      });
      input.addEventListener("blur", () => finish(true));
      nameEl.replaceWith(input);
      input.focus();
      input.select();
    };

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    exportBtn.textContent = "TCK";
    exportBtn.title = `Download ${bundle.name} retained streamlines as TCK`;
    exportBtn.onclick = () => {
      const ids = getSubsetIndices(t, "retained", bundle.id);
      const sub = extractSubsetData(t, ids);
      const bytes = writeTck({ vertices: sub.vertices, offsets: sub.offsets });
      downloadBlob(new Blob([bytes]), `${bundle.name.replaceAll(/[^a-zA-Z0-9._-]+/g, "_")}.tck`);
      status(`Exported ${ids.length} streamlines from ${bundle.name}`);
    };

    row.append(chk, nameEl, meta, renameBtn, exportBtn);
    host.append(row);
  }
}

function renderRoiList() {
  const host = $("roiList");
  host.innerHTML = "";
  for (const roi of state.rois) {
    const row = document.createElement("div");
    row.className = "ts-item-row";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = roi.enabled !== false;
    chk.ariaLabel = `Enable ${roi.name}`;
    chk.onchange = () => {
      roi.enabled = chk.checked;
      void bridge.syncRoiMeshes(state.rois);
    };

    const nameEl = document.createElement("span");
    nameEl.className = "ts-item-name";
    nameEl.textContent = `${roi.logic.toUpperCase()} · ${roi.name}`;
    nameEl.title = `${roi.name} (${roi.criterion})`;

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    rmBtn.textContent = "×";
    rmBtn.ariaLabel = `Remove ${roi.name}`;
    rmBtn.onclick = () => {
      state.rois = state.rois.filter((item) => item.id !== roi.id);
      renderRoiList();
      void bridge.syncRoiMeshes(state.rois);
      updateControlsAvailability();
    };

    row.append(chk, nameEl, rmBtn);
    host.append(row);
  }
  updateControlsAvailability();
}

function renderClusterList() {
  const host = $("clusterList");
  host.innerHTML = "";
  const shown = state.clusters.slice(0, 40);
  for (const cl of shown) {
    const row = document.createElement("div");
    row.className = "ts-item-row";

    const nameEl = document.createElement("span");
    nameEl.className = "ts-item-name";
    nameEl.textContent = `Cluster #${cl.id + 1}`;

    const meta = document.createElement("span");
    meta.className = "ts-item-meta";
    meta.textContent = `${cl.size} · ${cl.meanDistanceMm.toFixed(1)}mm`;

    const selBtn = document.createElement("button");
    selBtn.type = "button";
    selBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    selBtn.textContent = "Sel";
    selBtn.onclick = async () => {
      applySelectionUpdate(cl.indices, "replace");
      status(`Selected cluster #${cl.id + 1} (${cl.size} streamlines)`);
    };

    const bunBtn = document.createElement("button");
    bunBtn.type = "button";
    bunBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    bunBtn.textContent = "+B";
    bunBtn.title = "Promote cluster to named bundle";
    bunBtn.onclick = async () => {
      if (!state.tractogram) return;
      const color = BUNDLE_PALETTE[state.tractogram.bundles.length % BUNDLE_PALETTE.length];
      state.tractogram.bundles.push(
        createBundle({
          tractogramId: state.tractogram.id,
          name: `Cluster_${cl.id + 1}`,
          indices: cl.indices,
          color,
        }),
      );
      renderBundleList();
      await bridge.syncTractogram(state.tractogram, state.metrics);
      status(`Promoted cluster #${cl.id + 1} (${cl.size} streamlines) to bundle`);
    };

    row.append(nameEl, meta, selBtn, bunBtn);
    host.append(row);
  }
}

function refreshQuantifyPanel() {
  const t = state.tractogram;
  const grid = $("quantStatGrid");
  const histHost = $("lengthHistogramHost");
  if (!t) {
    grid.innerHTML = "";
    histHost.innerHTML = "";
    return;
  }
  const allIds = getSubsetIndices(t, "all");
  const retIds = getSubsetIndices(t, "retained");
  const voxelRes = Number($("quantVoxelRes").value) || 2.0;
  const selectedVolEntry =
    state.volumes.find((v) => v.id === $("quantVolumeSelect").value) ?? state.volumes[0] ?? null;
  const refVol = selectedVolEntry?.parsed ?? null;

  const origStats = computeBundleStatistics(t, allIds, {
    metrics: state.metrics,
    volume: refVol,
    voxelSizeMm: voxelRes,
  });
  const sharedHistRange =
    origStats.length.count > 0 ? [origStats.length.min, origStats.length.max] : null;
  const refStats = computeBundleStatistics(t, retIds, {
    metrics: state.metrics,
    volume: refVol,
    voxelSizeMm: voxelRes,
    histogramRange: sharedHistRange,
  });

  const fmt = (v, unit = "") => (Number.isFinite(v) ? `${v.toFixed(1)}${unit}` : "—");
  const cells = [
    ["Streamlines", `${refStats.streamlineCount} / ${origStats.streamlineCount}`],
    ["Length mean ± SD", `${fmt(refStats.length.mean)} ± ${fmt(refStats.length.sd, " mm")}`],
    ["Length median", `${fmt(refStats.length.median, " mm")} (orig ${fmt(origStats.length.median)})`],
    ["Volume", `${refStats.occupiedVolume.volumeMl.toFixed(2)} mL (orig ${origStats.occupiedVolume.volumeMl.toFixed(2)})`],
    ["Occupied voxels", `${refStats.occupiedVolume.voxelCount} (${refStats.occupiedVolume.gridDescription})`],
    ["Weighting", refStats.weighting],
  ];
  grid.innerHTML = cells
    .map(
      ([k, v]) =>
        `<div class="ts-stat-cell"><span class="ts-stat-label">${k}</span><span class="ts-stat-value">${v}</span></div>`,
    )
    .join("");
  histHost.innerHTML = renderLengthHistogramSvg(origStats.lengthHistogram, refStats.lengthHistogram);

  if (state.lastScalarResult) {
    const vol = state.volumes.find((v) => v.id === $("quantVolumeSelect").value)?.parsed;
    if (vol) runScalarSampling(false);
  }
}

function runScalarSampling(announce = true) {
  const t = state.tractogram;
  const volEntry = state.volumes.find((v) => v.id === $("quantVolumeSelect").value);
  if (!t || !volEntry) return;
  const numNodes = Number($("quantNodes").value) || 50;
  const interpolation = $("quantInterp").value;
  const allIds = getSubsetIndices(t, "all");
  const retIds = getSubsetIndices(t, "retained");

  const orig = sampleScalarAlongTract(t, allIds, { ...volEntry.parsed, name: volEntry.name }, { numNodes, interpolation });
  const refined = sampleScalarAlongTract(
    t,
    retIds,
    { ...volEntry.parsed, name: volEntry.name },
    { numNodes, interpolation, referenceCentroid: orig.centroid },
  );
  state.lastScalarResult = { original: orig, refined, volumeName: volEntry.name };

  const sumEl = $("scalarSummary");
  sumEl.hidden = false;
  const fmt = (v) => (Number.isFinite(v) ? v.toFixed(4) : "—");
  sumEl.textContent =
    `${volEntry.name} (${interpolation}): Refined ${fmt(refined.aggregate.mean)} ± ${fmt(refined.aggregate.sd)} vs Orig ${fmt(orig.aggregate.mean)} · OOB ${refined.outOfBoundsSamples}/${refined.totalSamples}`;
  $("profileChartHost").innerHTML = renderAlongTractProfileSvg(orig.profile, refined.profile, volEntry.name);
  updateControlsAvailability();
  if (announce) status(`Sampled ${volEntry.name} across ${numNodes} nodes`);
}

// 6. Selection & Classification mutations.
async function applySelectionUpdate(indices, mode = "replace") {
  const t = state.tractogram;
  if (!t) return;
  const sel = t.selection;
  if (mode === "replace") sel.fill(0);
  for (let i = 0; i < indices.length; i += 1) {
    const id = indices[i];
    if (id >= 0 && id < t.streamlineCount) {
      if (mode === "deselect") sel[id] = 0;
      else if (mode === "toggle") sel[id] = sel[id] ? 0 : 1;
      else sel[id] = 1;
    }
  }
  await bridge.syncTractogram(t, state.metrics, { selectionOnly: true });
  updateSelectionSummaryUi();
}

async function applyClassification(indices, newState, meta = {}) {
  const t = state.tractogram;
  if (!t || !state.history || !indices.length) return null;
  const op = state.history.applyClassification(t, indices, newState, meta);
  if (!op) return null;
  await bridge.syncTractogram(t, state.metrics);
  updateSelectionSummaryUi();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  return op;
}

async function classifySelected(newState, label) {
  const t = state.tractogram;
  if (!t) return;
  const ids = getSelectedIndices(t);
  if (!ids.length) return;
  if (newState === REVIEW_STATE.REJECTED && !bridge.displayOpts.showRejected) {
    for (let i = 0; i < ids.length; i += 1) t.selection[ids[i]] = 0;
  }
  const op = await applyClassification(ids, newState, { operation: `classify-${label}`, selectionMode: state.activeTool });
  if (op) status(`Marked ${op.affectedIds.length} streamlines as ${REVIEW_STATE_NAME[newState]}`);
}

async function invertSelection() {
  const t = state.tractogram;
  if (!t) return;
  const count = invertSelectionMask(t, getVisibilityMask());
  await bridge.syncTractogram(t, state.metrics, { selectionOnly: true });
  updateSelectionSummaryUi();
  status(`Inverted selection (${count.toLocaleString()} visible streamlines selected)`);
}

async function keepOnlySelected() {
  const t = state.tractogram;
  if (!t) return;
  const selected = getSelectedIndices(t);
  if (!selected.length) return;
  const toReject = getUnselectedVisibleIndices(t, getVisibilityMask());
  if (!toReject.length) {
    status("All visible streamlines are already selected");
    return;
  }
  t.selection.fill(0);
  const op = await applyClassification(toReject, REVIEW_STATE.REJECTED, {
    operation: "keep-only-selected",
    selectionMode: state.activeTool,
  });
  if (op) {
    status(
      `Kept ${selected.length.toLocaleString()} selected streamlines (rejected ${op.affectedIds.length.toLocaleString()} others)`,
    );
  }
}

// 7. Data loading pipeline (tractograms, MRI volumes, DICOM, editing history JSON).
async function commitTractogram(parsed, filename, sha) {
  const tract = createTractogram({
    ...parsed,
    name: filename,
    sha256: sha,
  });
  state.tractogram = tract;
  state.history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: tract.streamlineCount,
  });
  state.rois = [];
  state.clusters = [];
  state.lastScalarResult = null;
  clearDerivedTractPanels({
    scalarSummary: $("scalarSummary"),
    profileChartHost: $("profileChartHost"),
    qcSummary: $("qcSummary"),
  });
  state.brushAnchorMM = [...tract.bounds.center];
  state.crosshairMM = [...tract.bounds.center];
  bridge.displayOpts.slabCenterMm = tract.bounds.center[bridge.displayOpts.slabAxis];
  state.brushDepthOffsetMm = 0;
  $("brushDepth").value = "0";

  // Auto-select responsive visual LOD based on total vertex count so large tractograms
  // stay interactive on software WebGL/mobile while selection and export remain full-res.
  const autoDecimation =
    tract.vertexCount > 800000
      ? 8
      : tract.vertexCount > 250000
        ? 4
        : tract.vertexCount > 100000
          ? 2
          : 1;
  bridge.displayOpts.decimation = autoDecimation;
  $("decimationSelect").value = String(autoDecimation);
  $("lodNotice").hidden = autoDecimation <= 1;

  // Match default export format to loaded format.
  $("exportFormat").value = tract.format;

  state.metrics = computeAllStreamlineMetrics(tract);
  rebuildSpatialIndex();
  // Populate scalar options before mounting so scalar-colouring mode uses a
  // key that actually exists on the new tractogram rather than a stale key.
  populateScalarOptions();
  await bridge.mountTractogram(tract, state.metrics);

  $("emptyState").hidden = true;
  $("location").textContent = "RAS+ mm · drag to rotate · switch to Edit to pick, brush, or lasso";
  $("tractInfo").hidden = false;
  $("tractInfo").textContent = `${tract.name} (${tract.streamlineCount.toLocaleString()} streamlines, ${tract.format.toUpperCase()})`;
  $("dropZone").classList.add("has-files");
  $("outputSection").open = true;
  results.render();

  if (tract.warnings.length) {
    for (const w of tract.warnings) log.log(`Import warning: ${w}`, "warning");
  }

  renderBundleList();
  renderRoiList();
  renderClusterList();
  updateAlignmentBanner();
  updateSelectionSummaryUi();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
}

async function commitVolumes(volumeFiles, signal) {
  const loaded = [];
  for (const file of volumeFiles) {
    signal?.throwIfAborted();
    const buf = await file.arrayBuffer();
    signal?.throwIfAborted();
    const parsed = await readNiftiVolumeAsync(buf);
    const bounds = computeVolumeBounds(parsed.dims, parsed.affine);
    loaded.push({
      id: `vol_${Date.now()}_${loaded.length}`,
      name: file.name,
      file,
      parsed,
      bounds,
    });
  }
  state.volumes = loaded;
  const switchedLayout = await bridge.loadVolumes(loaded);
  if (switchedLayout) toolbar.setActive(switchedLayout);
  $("emptyState").hidden = true;
  $("volumeInfo").hidden = false;
  $("volumeInfo").textContent = `MRI: ${loaded.map((v) => v.name).join(", ")}`;
  $("dropZone").classList.add("has-files");
  populateVolumeOptions();
  updateAlignmentBanner();
  updateControlsAvailability();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
}

async function loadInputFiles(filesPromise, { signal, assertCurrent = () => {} } = {}) {
  if (state.loadingController) {
    throw new Error("A file load is already in progress. Wait or cancel, then retry.");
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onAbort, { once: true });
  state.loadingController = controller;
  $("imageInput").disabled = true;
  exampleControl.setDisabled(true);
  updateControlsAvailability();
  progress.begin("Loading files…");
  progress.setCancellable(true);

  try {
    const files = await filesPromise;
    controller.signal.throwIfAborted();
    assertCurrent();
    if (!files || !files.length) throw new Error("Choose at least one tractogram or MRI file.");

    const tractFiles = [];
    const historyFiles = [];
    const volumeCandidates = [];
    for (const file of files) {
      if (!file.size) throw new Error(`File '${file.name}' is empty.`);
      const detected = detectFileKind(file.name);
      if (detected.kind === "tractogram") tractFiles.push(file);
      else if (detected.kind === "history") historyFiles.push(file);
      else volumeCandidates.push(file);
    }

    if (volumeCandidates.length > 0) {
      progress.setProgress(0.25);
      status("Reading MRI volume…");
      const niftiFiles = await readImageFiles(volumeCandidates, { signal: controller.signal });
      controller.signal.throwIfAborted();
      assertCurrent();
      await commitVolumes(niftiFiles, controller.signal);
    }

    if (tractFiles.length > 0) {
      progress.setProgress(0.6);
      const tf = tractFiles[0];
      status(`Parsing ${tf.name}…`);
      const buf = await tf.arrayBuffer();
      controller.signal.throwIfAborted();
      assertCurrent();
      const sha = await sha256Hex(buf);
      const parsed = parseTractogramBytes(buf, tf.name);
      controller.signal.throwIfAborted();
      assertCurrent();
      await commitTractogram(parsed, tf.name, sha);
    }

    if (historyFiles.length > 0) {
      const hasImagingInput = tractFiles.length > 0 || volumeCandidates.length > 0;
      const validHistories = [];
      for (const hf of historyFiles) {
        const text = await hf.text();
        controller.signal.throwIfAborted();
        assertCurrent();
        let parsedJson = null;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          parsedJson = null;
        }
        const isTractStudioHistory =
          parsedJson &&
          typeof parsedJson === "object" &&
          String(parsedJson.schemaVersion || "").startsWith("tractstudio-history/");
        if (isTractStudioHistory) {
          validHistories.push({ file: hf, json: parsedJson });
        } else if (hasImagingInput) {
          log.log(`Ignored non-history JSON sidecar '${hf.name}'.`, "info");
        } else {
          throw new Error(
            `'${hf.name}' is not a TractStudio editing history JSON (missing tractstudio-history/* schemaVersion).`,
          );
        }
      }
      if (validHistories.length > 0) {
        if (!state.tractogram) {
          throw new Error("Load the source tractogram before replaying a TractStudio history JSON.");
        }
        const { file: hf, json: historyJson } = validHistories[0];
        state.history = replayEditHistory(state.tractogram, historyJson);
        state.metrics = computeAllStreamlineMetrics(state.tractogram);
        rebuildSpatialIndex();
        renderBundleList();
        await bridge.syncTractogram(state.tractogram, state.metrics);
        updateAlignmentBanner();
        updateSelectionSummaryUi();
        if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
        status(`Replayed ${state.history.appliedOperations.length} operations from ${hf.name}`);
      }
    }

    progress.end("Ready");
    const parts = [];
    if (tractFiles.length) parts.push(`${tractFiles[0].name} (${state.tractogram.streamlineCount} streamlines)`);
    if (volumeCandidates.length) parts.push(state.volumes.map((v) => v.name).join(", "));
    if (parts.length) status(`Loaded ${parts.join(" + ")}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    state.loadingController = null;
    $("imageInput").disabled = false;
    exampleControl.setDisabled(false);
    progress.stopTimer();
    progress.setCancellable(false);
    updateControlsAvailability();
  }
}

function importFiles(filesPromise) {
  exampleControl.cancel();
  return loadInputFiles(filesPromise).catch((err) => {
    const aborted = err?.name === "AbortError";
    status(aborted ? "Loading cancelled" : (err?.message ?? String(err)), !aborted);
  });
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  state.loadingController?.abort();
};

$("imageInput").addEventListener("change", (e) => {
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});
bindFileDrop($("dropZone"), importFiles);

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadInputFiles(Promise.resolve(files), { signal, assertCurrent });
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

// Quick built-in synthetic validation dataset button (pure source generator, no external fetch).
$("loadSyntheticBtn").onclick = async () => {
  const synth = generateSyntheticTractogram();
  const tckBytes = writeTck({ vertices: synth.vertices, offsets: synth.offsets });
  const nifti = generateSyntheticNifti();
  const tckFile = new File([tckBytes], "synthetic_validation.tck", { type: "application/octet-stream" });
  const niiFile = new File([nifti.bytes], "synthetic_linear_field.nii", { type: "application/octet-stream" });
  await importFiles(Promise.resolve([tckFile, niiFile]));
};

// 8. Display & Visualize event handlers.
$("colorMode").addEventListener("change", async (e) => {
  bridge.displayOpts.colorMode = e.target.value;
  $("scalarKeyField").hidden = e.target.value !== COLOR_MODE.SCALAR;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("renderStyle").addEventListener("change", async (e) => {
  bridge.displayOpts.renderStyle = e.target.value;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("scalarKeySelect").addEventListener("change", async (e) => {
  bridge.displayOpts.scalarKey = e.target.value;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("fiberRadius").addEventListener("change", async (e) => {
  bridge.displayOpts.fiberRadius = Math.max(0.05, Math.min(3, Number(e.target.value) || 0.45));
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("tractOpacity").addEventListener("change", async (e) => {
  bridge.displayOpts.opacity = Math.max(0.1, Math.min(1, Number(e.target.value) || 1));
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("decimationSelect").addEventListener("change", async (e) => {
  const dec = Math.max(1, Number.parseInt(e.target.value, 10) || 1);
  bridge.displayOpts.decimation = dec;
  $("lodNotice").hidden = dec <= 1;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
let lastVisibleVolumeMode = "slices";
$("volumeRender3D").addEventListener("change", (e) => {
  const mode = e.target.value;
  if (mode !== "off") {
    lastVisibleVolumeMode = mode;
    // When switching to full 3D Volume rendering at 100% alpha, default to translucent 0.35
    // so internal streamlines immediately shine through the 3D MRI instead of being occluded.
    if (mode === "composite" && bridge.displayOpts.volumeOpacity >= 0.99) {
      $("volumeOpacity").value = "0.35";
      $("volumeOpacityVal").textContent = "0.35";
      bridge.displayOpts.volumeOpacity = 0.35;
    } else if (bridge.displayOpts.volumeOpacity <= 0) {
      $("volumeOpacity").value = "1";
      $("volumeOpacityVal").textContent = "1.00";
      bridge.displayOpts.volumeOpacity = 1.0;
    }
  }
  void bridge.setVolumeRender3D(mode);
});
$("volumeOpacity").addEventListener("input", (e) => {
  const val = Math.max(0, Math.min(1, Number(e.target.value) || 0));
  $("volumeOpacityVal").textContent = val.toFixed(2);
  if (val > 0 && bridge.displayOpts.volumeRender3D === "off") {
    bridge.displayOpts.volumeRender3D = lastVisibleVolumeMode;
    $("volumeRender3D").value = lastVisibleVolumeMode;
  }
  void bridge.setVolumeOpacity(val);
});
$("showRejected").addEventListener("change", async (e) => {
  bridge.displayOpts.showRejected = e.target.checked;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});
$("showEndpoints").addEventListener("change", async (e) => {
  bridge.displayOpts.showEndpoints = e.target.checked;
  await bridge.syncTractogram(state.tractogram, state.metrics);
});

// 3D camera presets, orbit focus lock, and 3D helpers.
for (const btn of document.querySelectorAll("[data-camera]")) {
  btn.addEventListener("click", () => {
    const key = btn.dataset.camera;
    void bridge.setCameraPreset(key, { animate: true });
    const preset = CAMERA_PRESETS[key];
    if (preset) status(`3D Camera: ${preset.label}`);
  });
}
$("resetCameraBtn").onclick = () => {
  $("lockOrbitCrosshair").checked = false;
  lastOrbitFocusMM = null;
  bridge.resetCamera();
  status("Reset 3D camera");
};
$("lockOrbitCrosshair").addEventListener("change", (e) => {
  lastOrbitFocusMM = e.target.checked ? [...state.crosshairMM] : null;
  bridge.setOrbitFocus(e.target.checked, state.crosshairMM);
  status(e.target.checked ? "Locked 3D orbit pivot to crosshair" : "Unlocked 3D orbit pivot");
});
$("show3DCrosshair").addEventListener("change", (e) => {
  bridge.set3DHelpers({ show3DCrosshair: e.target.checked });
});
$("showOrientCube").addEventListener("change", (e) => {
  bridge.set3DHelpers({ showOrientCube: e.target.checked });
});

// Non-destructive display-only "Crop to slab".
const syncSlab = async () => {
  bridge.displayOpts.slabEnabled = $("slabEnabled").checked;
  bridge.displayOpts.slabAxis = Number.parseInt($("slabAxis").value, 10) || 0;
  bridge.displayOpts.slabThicknessMm = Math.max(0.5, Math.min(100, Number($("slabThickness").value) || 10));
  const centerSource = state.crosshairMM ?? state.tractogram?.bounds.center ?? [0, 0, 0];
  bridge.displayOpts.slabCenterMm = centerSource[bridge.displayOpts.slabAxis];
  await bridge.syncTractogram(state.tractogram, state.metrics);
};
$("slabEnabled").addEventListener("change", () => void syncSlab());
$("slabAxis").addEventListener("change", () => void syncSlab());
$("slabThickness").addEventListener("change", () => void syncSlab());

const syncClip = () => {
  $("clipDepthVal").textContent = Number($("clipDepth").value).toFixed(2);
  bridge.setClipPlane({
    enabled: $("clipEnabled").checked,
    depth: Number($("clipDepth").value),
    azimuth: Number($("clipAzimuth").value),
    elevation: Number($("clipElevation").value),
  });
};
$("clipEnabled").addEventListener("change", syncClip);
$("clipDepth").addEventListener("input", syncClip);
$("clipAzimuth").addEventListener("change", syncClip);
$("clipElevation").addEventListener("change", syncClip);

// Explicit non-destructive coordinate transform controls.
$("applyTranslateBtn").onclick = async () => {
  if (!state.tractogram || !state.history) return;
  const dx = Number($("txX").value) || 0;
  const dy = Number($("txY").value) || 0;
  const dz = Number($("txZ").value) || 0;
  const next = multiply4(translationMatrix(dx, dy, dz), state.tractogram.userTransform);
  state.history.applyTransform(state.tractogram, next, { description: `translate(${dx},${dy},${dz})` });
  state.metrics = computeAllStreamlineMetrics(state.tractogram);
  rebuildSpatialIndex();
  await bridge.syncTractogram(state.tractogram, state.metrics);
  updateAlignmentBanner();
  updateControlsAvailability();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  status(`Applied explicit RAS shift (${dx}, ${dy}, ${dz}) mm`);
};
$("flipLpsBtn").onclick = async () => {
  if (!state.tractogram || !state.history) return;
  const next = multiply4(lpsToRasMatrix(), state.tractogram.userTransform);
  state.history.applyTransform(state.tractogram, next, { description: "flip-lps-ras" });
  state.metrics = computeAllStreamlineMetrics(state.tractogram);
  rebuildSpatialIndex();
  await bridge.syncTractogram(state.tractogram, state.metrics);
  updateAlignmentBanner();
  updateControlsAvailability();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  status("Applied explicit LPS ↔ RAS X/Y sign flip");
};
$("resetTransformBtn").onclick = async () => {
  if (!state.tractogram || !state.history) return;
  state.history.applyTransform(state.tractogram, identity4(), { description: "reset-transform" });
  $("txX").value = "0";
  $("txY").value = "0";
  $("txZ").value = "0";
  state.metrics = computeAllStreamlineMetrics(state.tractogram);
  rebuildSpatialIndex();
  await bridge.syncTractogram(state.tractogram, state.metrics);
  updateAlignmentBanner();
  updateControlsAvailability();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  status("Restored original source coordinates");
};

// Bundle operations.
$("extractBundleBtn").onclick = async () => {
  const t = state.tractogram;
  if (!t) return;
  const ids = getSelectedIndices(t);
  if (!ids.length) return;
  const color = BUNDLE_PALETTE[t.bundles.length % BUNDLE_PALETTE.length];
  const bundle = createBundle({
    tractogramId: t.id,
    name: `Bundle_${t.bundles.length + 1}`,
    indices: ids,
    color,
  });
  t.bundles.push(bundle);
  renderBundleList();
  await bridge.syncTractogram(t, state.metrics);
  status(`Created ${bundle.name} with ${ids.length} streamlines`);
};
$("showAllBundlesBtn").onclick = async () => {
  if (!state.tractogram) return;
  for (const b of state.tractogram.bundles) b.visible = true;
  renderBundleList();
  await bridge.syncTractogram(state.tractogram, state.metrics);
};

// 9. Edit workspace buttons + Undo/Redo.
$("brushRadius").addEventListener("change", (e) => {
  state.brushRadiusMm = Math.max(0.1, Math.min(50, Number(e.target.value) || 8));
});
$("brushDepth").addEventListener("change", (e) => {
  state.brushDepthOffsetMm = Number(e.target.value) || 0;
});

$("acceptSelBtn").onclick = () => void classifySelected(REVIEW_STATE.ACCEPTED, "accept");
$("rejectSelBtn").onclick = () => void classifySelected(REVIEW_STATE.REJECTED, "reject");
$("uncertainSelBtn").onclick = () => void classifySelected(REVIEW_STATE.UNCERTAIN, "uncertain");
$("restoreSelBtn").onclick = () => void classifySelected(REVIEW_STATE.UNREVIEWED, "restore");
$("invertSelBtn").onclick = () => void invertSelection();
$("keepOnlySelBtn").onclick = () => void keepOnlySelected();
$("quickInvertBtn").onclick = $("invertSelBtn").onclick;
$("quickKeepOnlyBtn").onclick = $("keepOnlySelBtn").onclick;
$("quickAcceptBtn").onclick = $("acceptSelBtn").onclick;
$("quickRejectBtn").onclick = $("rejectSelBtn").onclick;
$("quickRestoreBtn").onclick = $("restoreSelBtn").onclick;

$("clearSelBtn").onclick = () => void applySelectionUpdate([], "replace");
$("restoreAllBtn").onclick = async () => {
  if (!state.tractogram) return;
  const rejIds = getSubsetIndices(state.tractogram, "rejected");
  if (!rejIds.length) return;
  const op = await applyClassification(rejIds, REVIEW_STATE.UNREVIEWED, { operation: "restore-all-rejected" });
  if (op) status(`Restored ${op.affectedIds.length} rejected streamlines`);
};

async function doUndo() {
  if (!state.tractogram || !state.history?.canUndo) return;
  const op = state.history.undo(state.tractogram);
  if (op?.kind === "transform") {
    state.metrics = computeAllStreamlineMetrics(state.tractogram);
    rebuildSpatialIndex();
  }
  await bridge.syncTractogram(state.tractogram, state.metrics);
  updateAlignmentBanner();
  updateSelectionSummaryUi();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  status(`Undid ${op.operation}`);
}

async function doRedo() {
  if (!state.tractogram || !state.history?.canRedo) return;
  const op = state.history.redo(state.tractogram);
  if (op?.kind === "transform") {
    state.metrics = computeAllStreamlineMetrics(state.tractogram);
    rebuildSpatialIndex();
  }
  await bridge.syncTractogram(state.tractogram, state.metrics);
  updateAlignmentBanner();
  updateSelectionSummaryUi();
  if (state.activeWorkspace === "quantify") refreshQuantifyPanel();
  status(`Redid ${op.operation}`);
}

$("undoBtn").onclick = () => void doUndo();
$("redoBtn").onclick = () => void doRedo();
$("quickUndoBtn").onclick = $("undoBtn").onclick;
$("quickRedoBtn").onclick = $("redoBtn").onclick;

// 10. Interactive Canvas Pointer Handlers (Pick, 3D Spherical Brush, 2D Screen-Space Lasso).
let pickDownPos = null;
$("gl1").addEventListener("pointerdown", (e) => {
  if (state.activeTool !== EDIT_TOOL.PICK || e.button !== 0) return;
  pickDownPos = [e.clientX, e.clientY];
});
$("gl1").addEventListener("pointerup", async (e) => {
  if (state.activeTool !== EDIT_TOOL.PICK || !pickDownPos || !state.tractogram) return;
  const moved = Math.hypot(e.clientX - pickDownPos[0], e.clientY - pickDownPos[1]);
  pickDownPos = null;
  if (moved > 5) return; // Was a camera orbit drag, not a pick click.
  const pt = bridge.clientToCanvas(e.clientX, e.clientY);
  if (!pt) return;
  const tile = bridge.getTileAtCanvasPoint(pt[0], pt[1]);
  if (!tile?.mvpMatrix || !tile?.leftTopWidthHeight) return;

  const hit = pickStreamlineAtCanvasPoint(
    state.tractogram,
    tile.mvpMatrix,
    tile.leftTopWidthHeight,
    pt[0],
    pt[1],
    {
      visibilityMask: getVisibilityMask(),
      tolerancePx: 14 * (window.devicePixelRatio || 1),
      worldClipPlanes: bridge.getSlabClipPlanes(),
    },
  );
  if (!hit) {
    status("No visible streamline under cursor");
    return;
  }
  state.lastPickedId = hit.streamlineId;
  state.brushAnchorMM = [...hit.hitMM];
  const mode = e.altKey ? "deselect" : e.shiftKey ? "toggle" : "replace";
  await applySelectionUpdate([hit.streamlineId], mode);
  status(`Picked streamline #${hit.streamlineId} (visible geometry)`);
});

let brushDragging = false;
let brushTouchedIds = new Set();
let lassoDragging = false;
let lassoPoints = [];

function resolveBrushCenterMM(canvasX, canvasY) {
  const tile = bridge.getTileAtCanvasPoint(canvasX, canvasY);
  if (!tile) return null;
  if (tile.axCorSag !== SLICE_TYPE.RENDER) {
    const mm = bridge.canvasToMM(canvasX, canvasY);
    return mm ? [mm[0], mm[1], mm[2]] : null;
  }
  if (!tile.mvpMatrix || !tile.leftTopWidthHeight) return null;
  const anchor = state.brushAnchorMM ?? state.tractogram?.bounds.center ?? [0, 0, 0];
  return rayAtDepthPlane(
    tile.mvpMatrix,
    tile.leftTopWidthHeight,
    canvasX,
    canvasY,
    anchor,
    state.brushDepthOffsetMm,
  );
}

async function applyBrushAt(centerMM) {
  const t = state.tractogram;
  if (!t || !centerMM) return;
  const action = $("brushAction").value;
  // When restoring rejected streamlines, allow brush to hit rejected ones too.
  const vis = getVisibilityMask({ includeRejected: action === "restore" });
  const hits = selectStreamlinesInSphere(t, centerMM, state.brushRadiusMm, {
    spatialIndex: state.spatialIndex,
    visibilityMask: vis,
    worldClipPlanes: bridge.getSlabClipPlanes(),
  });
  if (!hits.length) return;
  for (let i = 0; i < hits.length; i += 1) brushTouchedIds.add(hits[i]);
  if (action === "select" || action === "deselect") {
    await applySelectionUpdate(hits, action);
  }
}

$("interactionOverlay").addEventListener("pointerdown", async (e) => {
  if (!state.tractogram || e.button !== 0) return;
  const pt = bridge.clientToCanvas(e.clientX, e.clientY);
  if (!pt) return;
  $("interactionOverlay").setPointerCapture(e.pointerId);

  if (state.activeTool === EDIT_TOOL.BRUSH) {
    brushDragging = true;
    brushTouchedIds = new Set();
    const centerMM = resolveBrushCenterMM(pt[0], pt[1]);
    if (centerMM) {
      bridge.updateBrushSphere(centerMM, state.brushRadiusMm, true);
      overlay.setBrushMarker({ x: pt[0], y: pt[1], radiusPx: 14, label: `r=${state.brushRadiusMm}mm` });
      await applyBrushAt(centerMM);
    }
  } else if (state.activeTool === EDIT_TOOL.LASSO) {
    lassoDragging = true;
    lassoPoints = [[pt[0], pt[1]]];
    overlay.setLassoPoints(lassoPoints);
  }
});

$("interactionOverlay").addEventListener("pointermove", async (e) => {
  if (!state.tractogram) return;
  const pt = bridge.clientToCanvas(e.clientX, e.clientY);
  if (!pt) return;

  if (state.activeTool === EDIT_TOOL.BRUSH) {
    const centerMM = resolveBrushCenterMM(pt[0], pt[1]);
    if (centerMM) {
      bridge.updateBrushSphere(centerMM, state.brushRadiusMm, true);
      overlay.setBrushMarker({
        x: pt[0],
        y: pt[1],
        radiusPx: 14,
        label: `r=${state.brushRadiusMm}mm d=${state.brushDepthOffsetMm}mm`,
      });
      if (brushDragging) await applyBrushAt(centerMM);
    }
  } else if (state.activeTool === EDIT_TOOL.LASSO && lassoDragging) {
    const last = lassoPoints[lassoPoints.length - 1];
    if (!last || Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= 4) {
      lassoPoints.push([pt[0], pt[1]]);
      overlay.setLassoPoints(lassoPoints);
    }
  }
});

$("interactionOverlay").addEventListener("pointerup", async (e) => {
  if (!state.tractogram) return;
  if ($("interactionOverlay").hasPointerCapture(e.pointerId)) {
    $("interactionOverlay").releasePointerCapture(e.pointerId);
  }

  if (state.activeTool === EDIT_TOOL.BRUSH && brushDragging) {
    brushDragging = false;
    const touched = Array.from(brushTouchedIds);
    brushTouchedIds.clear();
    const action = $("brushAction").value;
    if (touched.length) {
      if (action === "reject") {
        const op = await applyClassification(touched, REVIEW_STATE.REJECTED, {
          operation: "brush-reject",
          selectionMode: "sphere-brush",
          spatialParams: { radiusMm: state.brushRadiusMm, depthOffsetMm: state.brushDepthOffsetMm },
        });
        if (op) status(`Brush rejected ${op.affectedIds.length} streamlines`);
      } else if (action === "restore") {
        // Only restore rejected streamlines so mixed strokes preserve Accepted / Uncertain classifications.
        const rejectedOnly = touched.filter((id) => state.tractogram.reviewState[id] === REVIEW_STATE.REJECTED);
        const op = await applyClassification(rejectedOnly, REVIEW_STATE.UNREVIEWED, {
          operation: "brush-restore",
          selectionMode: "sphere-brush",
          spatialParams: { radiusMm: state.brushRadiusMm, depthOffsetMm: state.brushDepthOffsetMm },
        });
        status(op ? `Brush restored ${op.affectedIds.length} streamlines` : "Brush hit 0 rejected streamlines to restore");
      } else {
        status(`Brush ${action}ed ${touched.length} streamlines`);
      }
    }
  } else if (state.activeTool === EDIT_TOOL.LASSO && lassoDragging) {
    lassoDragging = false;
    const poly = lassoPoints;
    lassoPoints = [];
    overlay.setLassoPoints([]);
    if (poly.length < 3) return;
    const tile = bridge.getTileAtCanvasPoint(poly[0][0], poly[0][1]) ?? bridge.getRenderTile();
    if (!tile?.mvpMatrix || !tile?.leftTopWidthHeight) return;

    const mode = $("lassoMode").value;
    const action = $("lassoAction").value;
    const vis = getVisibilityMask({ includeRejected: action === "restore" });
    const hits = selectStreamlinesInLasso(state.tractogram, tile.mvpMatrix, tile.leftTopWidthHeight, poly, {
      mode,
      visibilityMask: vis,
      worldClipPlanes: bridge.getSlabClipPlanes(),
    });
    if (action === "reject") {
      const op = await applyClassification(hits, REVIEW_STATE.REJECTED, {
        operation: "lasso-reject",
        selectionMode: `lasso:${mode}`,
      });
      status(op ? `Lasso rejected ${op.affectedIds.length} streamlines` : "Lasso hit 0 unrejected streamlines");
    } else if (action === "restore") {
      // Only restore rejected streamlines so mixed strokes preserve Accepted / Uncertain classifications.
      const rejectedOnly = Array.from(hits).filter((id) => state.tractogram.reviewState[id] === REVIEW_STATE.REJECTED);
      const op = await applyClassification(rejectedOnly, REVIEW_STATE.UNREVIEWED, {
        operation: "lasso-restore",
        selectionMode: `lasso:${mode}`,
      });
      status(op ? `Lasso restored ${op.affectedIds.length} streamlines` : "Lasso hit 0 rejected streamlines to restore");
    } else {
      await applySelectionUpdate(hits, action);
      status(`Lasso (${mode}) matched ${hits.length} streamlines`);
    }
  }
});

// Mouse wheel in Brush mode adjusts 3D depth plane (or Shift+Wheel adjusts radius in mm).
$("interactionOverlay").addEventListener(
  "wheel",
  (e) => {
    if (state.activeTool !== EDIT_TOOL.BRUSH) return;
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    if (e.shiftKey) {
      const step = state.brushRadiusMm < 2 ? 0.1 : 0.5;
      state.brushRadiusMm = Math.max(0.1, Math.min(50, Number((state.brushRadiusMm - dir * step).toFixed(2))));
      $("brushRadius").value = String(state.brushRadiusMm);
    } else {
      state.brushDepthOffsetMm = Math.max(-150, Math.min(150, state.brushDepthOffsetMm + dir * 2));
      $("brushDepth").value = String(state.brushDepthOffsetMm);
    }
    const pt = bridge.clientToCanvas(e.clientX, e.clientY);
    if (pt) {
      const centerMM = resolveBrushCenterMM(pt[0], pt[1]);
      if (centerMM) bridge.updateBrushSphere(centerMM, state.brushRadiusMm, true);
    }
  },
  { passive: false },
);

// 11. ROI-based selection controls.
$("addSphereRoiBtn").onclick = async () => {
  if (!state.tractogram) return;
  const r = Math.max(0.2, Number($("roiRadius").value) || 12);
  const center = [...(state.crosshairMM ?? state.tractogram.bounds.center)];
  state.rois.push({
    id: `roi_${state.nextRoiUid++}`,
    name: `Sphere r=${r}mm (${center.map((v) => v.toFixed(0)).join(",")})`,
    type: "sphere",
    center,
    radiusMm: r,
    logic: $("roiLogic").value,
    criterion: $("roiCriterion").value,
    enabled: true,
  });
  renderRoiList();
  await bridge.syncRoiMeshes(state.rois);
};

$("addBoxRoiBtn").onclick = async () => {
  if (!state.tractogram) return;
  const h = Math.max(0.2, Number($("roiBoxHalf").value) || 12);
  const center = [...(state.crosshairMM ?? state.tractogram.bounds.center)];
  state.rois.push({
    id: `roi_${state.nextRoiUid++}`,
    name: `Box ±${h}mm (${center.map((v) => v.toFixed(0)).join(",")})`,
    type: "box",
    center,
    halfExtents: [h, h, h],
    logic: $("roiLogic").value,
    criterion: $("roiCriterion").value,
    enabled: true,
  });
  renderRoiList();
  await bridge.syncRoiMeshes(state.rois);
};

$("roiMaskInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const parsed = await readNiftiVolumeAsync(await file.arrayBuffer());
    const roi = prepareMaskRoi({
      id: `roi_${state.nextRoiUid++}`,
      name: file.name,
      data: parsed.data,
      dims: parsed.dims,
      affine: parsed.affine,
      logic: $("roiLogic").value,
      criterion: $("roiCriterion").value,
    });
    state.rois.push(roi);
    renderRoiList();
    status(`Added NIfTI ROI mask ${file.name}`);
  } catch (err) {
    status(`Failed to read ROI mask: ${err.message}`, true);
  }
});

$("applyRoiSelectBtn").onclick = async () => {
  if (!state.tractogram || !state.rois.length) return;
  const hits = evaluateRoiRules(state.tractogram, state.rois, {
    visibilityMask: getVisibilityMask({ applySlab: false }),
  });
  await applySelectionUpdate(hits, "replace");
  status(`ROI rules selected ${hits.length} streamlines`);
};
$("clearRoisBtn").onclick = async () => {
  state.rois = [];
  renderRoiList();
  await bridge.syncRoiMeshes(state.rois);
};

// 12. Quality Control (Geometric flagging + QuickBundles clustering).
function evaluateQcFlags({ minLengthMm, maxLengthMm, maxTurningAngleDeg, maxTortuosity, flagLoops }) {
  const t = state.tractogram;
  const m = state.metrics;
  if (!t || !m) return new Uint32Array(0);
  const flagged = [];
  for (let s = 0; s < t.streamlineCount; s += 1) {
    const reasons = [];
    if (minLengthMm > 0 && m.lengthMm[s] < minLengthMm) reasons.push("short");
    if (maxLengthMm > 0 && m.lengthMm[s] > maxLengthMm) reasons.push("long");
    if (maxTurningAngleDeg > 0 && m.maxTurningAngleDeg[s] > maxTurningAngleDeg) reasons.push("angle");
    if (maxTortuosity > 0 && m.tortuosity[s] > maxTortuosity) reasons.push("tortuosity");
    if (flagLoops && m.isLoop[s]) reasons.push("loop");
    if (reasons.length > 0) flagged.push(s);
  }
  return Uint32Array.from(flagged);
}

function readQcThresholds() {
  return {
    minLengthMm: Number($("qcMinLen").value) || 0,
    maxLengthMm: Number($("qcMaxLen").value) || 0,
    maxTurningAngleDeg: Number($("qcMaxAngle").value) || 0,
    maxTortuosity: Number($("qcMaxTort").value) || 0,
    flagLoops: $("qcFlagLoops").checked,
  };
}

$("qcFlagBtn").onclick = async () => {
  if (!state.tractogram) return;
  const thresholds = readQcThresholds();
  const flagged = evaluateQcFlags(thresholds);
  await applySelectionUpdate(flagged, "replace");
  $("qcSummary").textContent = `Flagged ${flagged.length} of ${state.tractogram.streamlineCount} streamlines into selection for review.`;
  status(`QC flagged ${flagged.length} streamlines into selection`);
};

$("qcRejectFlaggedBtn").onclick = async () => {
  if (!state.tractogram) return;
  const thresholds = readQcThresholds();
  const flagged = evaluateQcFlags(thresholds);
  const op = await applyClassification(flagged, REVIEW_STATE.REJECTED, {
    operation: "qc-reject-flagged",
    filterThresholds: thresholds,
  });
  $("qcSummary").textContent = `Rejected ${op?.affectedIds.length ?? 0} QC-flagged streamlines (reversible with Undo).`;
  status(`Rejected ${op?.affectedIds.length ?? 0} QC-flagged streamlines`);
};

$("runClusterBtn").onclick = () => {
  if (!state.tractogram) return;
  const thresh = Math.max(1, Number($("qbThreshold").value) || 15);
  const retained = getSubsetIndices(state.tractogram, "retained");
  const t0 = performance.now();
  state.clusters = runQuickBundles(state.tractogram, retained, { thresholdMm: thresh, numPoints: 12 });
  renderClusterList();
  updateControlsAvailability();
  status(`QuickBundles found ${state.clusters.length} clusters (${(performance.now() - t0).toFixed(0)} ms)`);
};

$("selectSmallClustersBtn").onclick = async () => {
  if (!state.tractogram || !state.clusters.length) return;
  const maxSize = Math.max(1, Number($("qbSmallMax").value) || 3);
  const ids = [];
  for (const cl of state.clusters) {
    if (cl.size <= maxSize) {
      for (let i = 0; i < cl.indices.length; i += 1) ids.push(cl.indices[i]);
    }
  }
  await applySelectionUpdate(ids, "replace");
  status(`Selected ${ids.length} streamlines in clusters ≤ ${maxSize}`);
};

// 13. Quantify workspace controls.
$("sampleScalarBtn").onclick = () => runScalarSampling(true);
$("quantVolumeSelect").addEventListener("change", () => refreshQuantifyPanel());
$("quantVoxelRes").addEventListener("change", () => refreshQuantifyPanel());
$("exportProfileCsvBtn").onclick = () => {
  if (!state.lastScalarResult) return;
  const csv = formatAlongTractCsv(
    state.lastScalarResult.original.profile,
    state.lastScalarResult.refined.profile,
  );
  const base = stripTractExtension(state.tractogram?.name ?? "tract");
  downloadBlob(new Blob([csv], { type: "text/csv" }), `${base}_along_tract_profile.csv`);
  status("Exported along-tract profile CSV");
};

// 14. Primary Export & Provenance pipeline.
function buildExportArtifacts({
  subset = $("exportSubset").value,
  format = $("exportFormat").value,
  referenceVolume = undefined,
} = {}) {
  const t = state.tractogram;
  if (!t) throw new Error("Load a tractogram before exporting.");
  const ids = getSubsetIndices(t, subset);
  const sub = extractSubsetData(t, ids);
  const baseName = stripTractExtension(t.name);
  const suffix = subset === "retained" ? "refined" : subset;

  // Remap bundle groups for TRX export, deduplicating identical display names (null-prototype map).
  const groups = Object.create(null);
  if (format === "trx") {
    const idToSubIdx = new Map();
    for (let i = 0; i < ids.length; i += 1) idToSubIdx.set(ids[i], i);
    for (const bundle of t.bundles) {
      if (bundle.isPrimary || bundle.isSyntheticUnassigned) continue;
      const mapped = [];
      for (let i = 0; i < bundle.indices.length; i += 1) {
        const mappedIdx = idToSubIdx.get(bundle.indices[i]);
        if (mappedIdx !== undefined) mapped.push(mappedIdx);
      }
      if (mapped.length > 0) {
        let key = bundle.name;
        let dup = 2;
        while (Object.hasOwn(groups, key)) {
          key = `${bundle.name}_${dup++}`;
        }
        groups[key] = Uint32Array.from(mapped);
      }
    }
  }

  const resolvedRefVol =
    referenceVolume !== undefined ? referenceVolume : (state.volumes[0]?.parsed ?? null);

  let synthesizedGrid = false;
  if (format === "trk") {
    synthesizedGrid = buildTrkHeader({
      vertices: sub.vertices,
      sourceHeader: t.sourceHeader,
      referenceVolume: resolvedRefVol,
    }).synthesized;
  } else if (format === "trx") {
    synthesizedGrid = resolveTrxReferenceGrid({
      vertices: sub.vertices,
      sourceHeader: t.sourceHeader,
      referenceVolume: resolvedRefVol,
    }).synthesized;
  }
  if (synthesizedGrid) {
    log.log(
      `Export warning: no reference MRI or source voxel grid available; synthesized a 1 mm RAS bounding-box header for ${format.toUpperCase()} export.`,
      "warning",
    );
  }

  const tractBytes = serializeTractogram(format, {
    vertices: sub.vertices,
    offsets: sub.offsets,
    dpv: sub.dpv,
    dps: sub.dps,
    groups,
    sourceHeader: t.sourceHeader,
    referenceVolume: resolvedRefVol,
    metadata: {
      source_name: t.name,
      source_sha256: t.sha256,
      tractstudio_version: APP.version,
      subset,
    },
  });

  const tractFile = new File([tractBytes], `${baseName}_${suffix}.${format}`, {
    type: "application/octet-stream",
  });
  const historyJson = JSON.stringify(state.history.toJSON(t), null, 2);
  const historyFile = new File([historyJson], `${baseName}_history.json`, {
    type: "application/json",
  });

  // Review state CSV mapping stable original streamline IDs -> state.
  const csvLines = ["streamline_id,review_state,selected"];
  for (let s = 0; s < t.streamlineCount; s += 1) {
    csvLines.push(`${s},${REVIEW_STATE_NAME[t.reviewState[s]] ?? "unreviewed"},${t.selection[s] ? 1 : 0}`);
  }
  const maskFile = new File([`${csvLines.join("\n")}\n`], `${baseName}_classifications.csv`, {
    type: "text/csv",
  });

  results.render({
    tractogram: {
      description: `${ids.length.toLocaleString()} streamlines (${format.toUpperCase()})`,
      file: tractFile,
    },
    history: {
      description: `Editing history (${state.history.appliedOperations.length} ops)`,
      file: historyFile,
    },
    classifications: {
      description: `Per-streamline review mask (${t.streamlineCount} rows)`,
      file: maskFile,
    },
  });
  $("outputSection").open = true;
  progress.end("Export ready");
  status(`Prepared ${tractFile.name} (${ids.length.toLocaleString()} streamlines) + history JSON`);

  return {
    tractFile,
    historyFile,
    maskFile,
    exportedCount: ids.length,
    totalCount: t.streamlineCount,
  };
}

$("runButton").onclick = () => {
  try {
    buildExportArtifacts();
  } catch (err) {
    status(err?.message ?? String(err), true);
  }
};

$("exportHistoryBtn").onclick = () => {
  if (!state.tractogram || !state.history) return;
  const json = JSON.stringify(state.history.toJSON(state.tractogram), null, 2);
  const base = stripTractExtension(state.tractogram.name);
  downloadBlob(new Blob([json], { type: "application/json" }), `${base}_history.json`);
  status(`Downloaded ${base}_history.json`);
};

// 15. Keyboard shortcuts (guarded against typing in inputs/selects, open dialogs, and browser modifiers).
window.addEventListener("keydown", (e) => {
  const active = document.activeElement;
  const tag = active?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active?.isContentEditable) return;
  if (document.querySelector(".nd-modal.open, dialog[open], [role='dialog']:not([aria-hidden='true']):not([hidden])")) {
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    if (e.shiftKey) void doRedo();
    else void doUndo();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "y") {
    e.preventDefault();
    void doRedo();
    return;
  }
  // Never intercept browser/OS modifier shortcuts (Cmd/Ctrl+R, Cmd/Ctrl+A, Alt+*, etc.).
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === "1") setEditTool(EDIT_TOOL.NAVIGATE);
  else if (key === "2") setEditTool(EDIT_TOOL.PICK);
  else if (key === "3") setEditTool(EDIT_TOOL.BRUSH);
  else if (key === "4") setEditTool(EDIT_TOOL.LASSO);
  else if (key === "a" && state.tractogram) void classifySelected(REVIEW_STATE.ACCEPTED, "accept");
  else if ((key === "r" || e.key === "Delete" || e.key === "Backspace") && state.tractogram) {
    void classifySelected(REVIEW_STATE.REJECTED, "reject");
  } else if (key === "u" && state.tractogram) void classifySelected(REVIEW_STATE.UNCERTAIN, "uncertain");
  else if (key === "e" && state.tractogram) void classifySelected(REVIEW_STATE.UNREVIEWED, "restore");
  else if (key === "i" && state.tractogram) void invertSelection();
  else if (e.key === "Escape") {
    overlay.setLassoPoints([]);
    lassoDragging = false;
    void applySelectionUpdate([], "replace");
  }
});

// 16. WebMCP automation + viewer registration.
registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    refine: async ({ inputs, parameters = {}, signal }) => {
      const files = [...(inputs.tractogram ?? []), ...(inputs.image ?? [])];
      await loadInputFiles(Promise.resolve(files), { signal });
      signal?.throwIfAborted();

      const minLengthMm = Number(parameters.minLengthMm ?? 0);
      const maxLengthMm = Number(parameters.maxLengthMm ?? 0);
      const maxTurningAngleDeg = Number(parameters.maxTurningAngleDeg ?? 0);
      const removeLoops = Boolean(parameters.removeLoops ?? false);
      const exportFormat = parameters.exportFormat ?? state.tractogram.format ?? "tck";

      if (minLengthMm > 0 || maxLengthMm > 0 || maxTurningAngleDeg > 0 || removeLoops) {
        const flagged = evaluateQcFlags({
          minLengthMm,
          maxLengthMm,
          maxTurningAngleDeg,
          maxTortuosity: 0,
          flagLoops: removeLoops,
        });
        if (flagged.length > 0) {
          await applyClassification(flagged, REVIEW_STATE.REJECTED, {
            operation: "automation-qc-filter",
            filterThresholds: { minLengthMm, maxLengthMm, maxTurningAngleDeg, removeLoops },
          });
        }
      }

      const hasRunImage = Boolean(inputs.image && inputs.image.length > 0);
      const exported = buildExportArtifacts({
        subset: "retained",
        format: exportFormat,
        referenceVolume: hasRunImage ? (state.volumes[0]?.parsed ?? null) : null,
      });
      const review = summarizeReviewStates(state.tractogram);
      return {
        artifacts: [
          { role: "tractogram", file: exported.tractFile },
          { role: "history", file: exported.historyFile },
        ],
        provenance: {
          method: "tractstudio-non-destructive-refinement",
          coordinateSystem: APP.coordinateSystem,
          sourceSha256: state.tractogram.sha256,
          operationsApplied: state.history.appliedOperations.length,
        },
        measurements: {
          streamlinesOriginal: review.total,
          streamlinesRetained: review.retained,
          streamlinesRejected: review.rejected,
        },
      };
    },
  },
});

registerViewer(
  "image",
  createNiivueAdapter(bridge.viewer, {
    tabs: {
      list: () => [
        { id: "hero3d", label: "3D + Slices", active: bridge.displayOpts.layout === "hero3d" },
        { id: "render", label: "3D", active: bridge.displayOpts.layout === "render" },
        { id: "multiplanar", label: "3-Plane", active: bridge.displayOpts.layout === "multiplanar" },
        { id: "axial", label: "Axial", active: bridge.displayOpts.layout === "axial" },
        { id: "coronal", label: "Coronal", active: bridge.displayOpts.layout === "coronal" },
        { id: "sagittal", label: "Sagittal", active: bridge.displayOpts.layout === "sagittal" },
      ],
      select: (id) => {
        bridge.setLayout(id);
        toolbar.setActive(id);
      },
    },
    regions: {
      list: () =>
        state.tractogram
          ? state.tractogram.bundles.map((b) => ({
              id: b.id,
              name: b.name,
              streamlines: b.indices.length,
              visible: b.visible,
            }))
          : [],
    },
  }),
);

// Attach viewer eagerly on startup so canvas & WebGL are ready before first drop/example.
bridge.attach().catch((err) => {
  status(`WebGL viewer initialization failed: ${err?.message ?? err}`, true);
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  state.loadingController?.abort();
  bridge.destroy();
});

// Expose a clean read-only inspection handle for automated browser tests.
window.__tractstudio = {
  getState: () => state,
  bridge,
  setWorkspace,
  setEditTool,
  applySelectionUpdate,
  classifySelected,
  invertSelection,
  keepOnlySelected,
  doUndo,
  doRedo,
  buildExportArtifacts,
};

export default Object.freeze({ workspace, toolbar, log, info, results, bridge, state });
