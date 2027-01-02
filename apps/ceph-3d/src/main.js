// Ceph 3D: 3D CBCT cephalometry, Swennen anatomical frame, bilateral symmetry & cants.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertTotalInputSize,
  buildDentalOutputs,
  canvasToPngBytes,
  createMprCanvasViewer,
  drawMprBadge,
  generateCeph3dPhantom,
  orthoPanelToVoxel,
  populateSelect,
  voxelToWorld,
  worldToOrthoPanel,
} from "@neurodesk/dental-core";
import { loadCbctVolume, mountDentalWorkspace } from "@neurodesk/dental-core/workspace";
import { APP, isVerifiedCeph3dPhantom, LANDMARK_DEFS } from "./config.js";
import {
  buildAnatomicalFrame3d,
  buildCeph3dCsv,
  buildCeph3dReportJson,
  computeCeph3dAnalysis,
  intersectPlaneWithSlice,
} from "./core/ceph3d.js";
import { renderCeph3dReport } from "./display.js";
import examples from "../examples.json";

let volState = null;
let landmarks = {};
let landmarkSource = "user-placed";
let loading = null;
let loadSeq = 0;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "3D CBCT cephalometry & symmetry",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({ id: "technicalLog", resizable: true }),
  info: createInfoDialog(),
  defaultView: "mpr",
  resultViewForStage: (stage) => (stage === "snapshot" ? "mpr" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    ws.progress.begin(`Downloading ${example.label}…`);
    try {
      const files = await fetchFiles();
      assertCurrent();
      await loadCbctFiles(files, signal);
      assertCurrent();
    } catch (err) {
      ws.progress.reset();
      throw err;
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) {
      ws.setEmptyStateHidden(Boolean(volState));
      mprViewer.render();
    } else {
      ws.setEmptyStateHidden(true);
    }
  },
  onCancel: () => loading?.abort(),
});

const { $ } = ws;

function populateLandmarkSelect() {
  populateSelect($("activeLandmark"), LANDMARK_DEFS, {
    getValue: (def) => def.id,
    getLabel: (def) => `${def.id} — ${def.label}${landmarks[def.id] ? " ✓" : ""}`,
    preserveValue: true,
  });
}

function updateSliderForPlane() {
  if (!volState) return 0;
  const plane = $("activePlane").value;
  const maxIdx = plane === "axial"
    ? volState.vol.dims[2] - 1
    : (plane === "coronal" ? volState.vol.dims[1] - 1 : volState.vol.dims[0] - 1);
  $("sliceSlider").max = String(Math.max(0, maxIdx));
  const mid = Math.floor(maxIdx / 2);
  $("sliceSlider").value = String(mid);
  $("sliceValue").textContent = `${mid} / ${maxIdx}`;
  return mid;
}

const mprViewer = createMprCanvasViewer($("canvas"), {
  layout: "single",
  windowWidth: 2600,
  windowCenter: 450,
  showCrosshairs: false,
  imageSmoothing: true,
  syncSlicesOnPick: false,
  minWidth: 320,
  minHeight: 240,
  getPanels: ({ volume, w, h }) => {
    if (!volume) return [];
    const plane = $("activePlane").value;
    const idx = Number($("sliceSlider").value) || 0;
    return [{
      id: "main",
      plane,
      sliceIndex: idx,
      rect: { x: 0, y: 0, w, h },
      pad: 12,
      title: "",
    }];
  },
  getPanelOverlay: (ctx, { volume, plane, slice, rect, transform, palette }) => {
    const idx = slice.index;
    const curSlices = { axial: idx, sagittal: idx, coronal: idx };
    const projectWorldToSlice = (pt) => worldToOrthoPanel(volume, plane, pt, curSlices);
    const sliceCornerToWorld = (col, row) =>
      voxelToWorld(volume.affine, ...orthoPanelToVoxel(plane, col, row, volume.dims, idx));

    const drawPill = (text, x, y, fgColor) => {
      ctx.font = "600 11px Inter, system-ui, sans-serif";
      const boxW = Math.ceil(ctx.measureText(text).width) + 12;
      const bx = Math.max(6, Math.min(rect.w - boxW - 6, x));
      const by = Math.max(15, Math.min(rect.h - 15, y + 9));
      drawMprBadge(ctx, text, bx, by, palette, {
        align: "left",
        fgColor,
        bgAlpha: 0.88,
        borderColor: fgColor,
      });
    };

    const run = ws.getRun();
    if (run) {
      const frame = run.frame;
      const cornersWorld = [
        sliceCornerToWorld(0, 0),
        sliceCornerToWorld(slice.width - 1, 0),
        sliceCornerToWorld(slice.width - 1, slice.height - 1),
        sliceCornerToWorld(0, slice.height - 1),
      ];

      if (frame) {
        const planeSpecs = [
          {
            label: "FH",
            origin: frame.fhOrigin || frame.origin,
            normal: frame.eSuperior,
            color: "#38bdf8",
            dash: [7, 4],
          },
          {
            label: "MSP",
            origin: frame.origin,
            normal: frame.eRight,
            color: "#34d399",
            dash: [4, 4],
          },
        ];
        for (const spec of planeSpecs) {
          const seg = intersectPlaneWithSlice(spec.origin, spec.normal, cornersWorld, slice.width, slice.height);
          if (!seg) continue;
          const [x1, y1] = transform.toCanvas(seg[0][0], seg[0][1]);
          const [x2, y2] = transform.toCanvas(seg[1][0], seg[1][1]);
          ctx.save();
          ctx.strokeStyle = spec.color;
          ctx.lineWidth = 2;
          ctx.setLineDash(spec.dash);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.restore();
          const lx = x1 < x2 ? x1 + 8 : x2 + 8;
          const ly = x1 < x2 ? y1 - 22 : y2 - 22;
          drawPill(spec.label, lx, ly, spec.color);
        }
      }

      const lineSpecs = [];
      if (plane === "sagittal") {
        lineSpecs.push(
          { a: landmarks.S, b: landmarks.N, label: "S–N", color: "#f59e0b", width: 2.2 },
          { a: landmarks.N, b: landmarks.A, label: "N–A", color: "#c084fc", width: 1.6 },
          { a: landmarks.N, b: landmarks.B, label: "N–B", color: "#fb7185", width: 1.6 },
        );
        if (landmarks.GoR && landmarks.GoL && landmarks.Me) {
          const goMid = [
            0.5 * (landmarks.GoR[0] + landmarks.GoL[0]),
            0.5 * (landmarks.GoR[1] + landmarks.GoL[1]),
            0.5 * (landmarks.GoR[2] + landmarks.GoL[2]),
          ];
          lineSpecs.push({ a: goMid, b: landmarks.Me, label: "Go–Me", color: "#facc15", width: 1.8 });
        }
      } else if (plane === "coronal") {
        lineSpecs.push(
          { a: landmarks.PoR, b: landmarks.PoL, label: "PoR–PoL", color: "#38bdf8", width: 1.8 },
          { a: landmarks.OrR, b: landmarks.OrL, label: "OrR–OrL", color: "#f59e0b", width: 1.8 },
          { a: landmarks.GoR, b: landmarks.GoL, label: "GoR–GoL", color: "#facc15", width: 1.8 },
          { a: landmarks.U6R, b: landmarks.U6L, label: "U6R–U6L", color: "#c084fc", width: 1.8 },
        );
      } else {
        lineSpecs.push(
          { a: landmarks.S, b: landmarks.N, label: "S–N", color: "#f59e0b", width: 2 },
          { a: landmarks.PoR, b: landmarks.PoL, label: "PoR–PoL", color: "#38bdf8", width: 1.6 },
          { a: landmarks.OrR, b: landmarks.OrL, label: "OrR–OrL", color: "#c084fc", width: 1.6 },
        );
      }

      for (const seg of lineSpecs) {
        if (!seg.a || !seg.b) continue;
        const pa = projectWorldToSlice(seg.a);
        const pb = projectWorldToSlice(seg.b);
        const [ax, ay] = transform.toCanvas(pa.col, pa.row);
        const [bx, by] = transform.toCanvas(pb.col, pb.row);
        ctx.save();
        ctx.strokeStyle = seg.color;
        ctx.lineWidth = seg.width;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.restore();
        drawPill(seg.label, 0.5 * (ax + bx) + 6, 0.5 * (ay + by) - 20, seg.color);
      }

      const s = run.result.sagittal;
      const summaryParts = [];
      if (s.snFhDeg !== null) summaryParts.push(`SN–FH ${s.snFhDeg.toFixed(1)}°`);
      if (s.anbDeg !== null) summaryParts.push(`ANB ${s.anbDeg.toFixed(1)}°`);
      if (s.fmaDeg !== null) summaryParts.push(`FMA ${s.fmaDeg.toFixed(1)}°`);
      if (run.result.asymmetry.mentonDeviationMm !== null) {
        summaryParts.push(`Me ${run.result.asymmetry.mentonDeviationMm.toFixed(1)} mm`);
      }
      const badge = summaryParts.length
        ? `3D Frame · ${summaryParts.join(" · ")}`
        : `3D Ceph · ${run.result.provenanceStatus.placedCount} landmarks`;
      drawPill(badge, 10, 10, palette.fg);
    }

    const activeId = $("activeLandmark").value;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    for (const [id, pt] of Object.entries(landmarks)) {
      const { col, row, deltaVox } = projectWorldToSlice(pt);
      if (deltaVox > 6) continue;
      const [cx, cy] = transform.toCanvas(col, row);
      ctx.beginPath();
      ctx.arc(cx, cy, id === activeId ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = id === activeId ? "#facc15" : palette.accent;
      ctx.fill();
      ctx.fillStyle = palette.fg;
      ctx.fillText(id, cx + 6, cy - 3);
    }
  },
  onSliceChange: (slices) => {
    const plane = $("activePlane").value;
    const maxIdx = Number($("sliceSlider").max) || 0;
    const idx = Math.max(0, Math.min(maxIdx, slices[plane]));
    $("sliceSlider").value = String(idx);
    $("sliceValue").textContent = `${idx} / ${maxIdx}`;
  },
  onPick: (hit) => {
    if (!volState || !hit.inBounds || !hit.worldMm) return;
    const ras = hit.worldMm.map((v) => Number(v.toFixed(2)));
    const id = $("activeLandmark").value;
    landmarks[id] = ras;
    landmarkSource = volState.verified || volState.skull ? "example-modified" : "user-placed";
    ws.clearRun({ resetView: false });
    populateLandmarkSelect();
    $("location").textContent = `Placed ${id} at RAS (${ras.join(", ")}) mm`;
  },
});
ws.onDestroy(() => mprViewer.destroy());

async function loadCbctFiles(rawFiles, signal) {
  const seq = ++loadSeq;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  $("runButton").disabled = true;
  ws.progress.begin("Loading dental CBCT…");
  ws.status("Loading dental CBCT…");
  try {
    const fileList = Array.from(rawFiles || []);
    const loaded = await loadCbctVolume(fileList, {
      readImageFiles,
      signal: controller.signal,
      emptyMessage: "Choose a dental CBCT NIfTI (.nii/.nii.gz) or DICOM series.",
    });
    controller.signal.throwIfAborted();
    if (seq !== loadSeq) return;

    const { file: primaryFile, vol, sha256: digest } = loaded;
    const verified = isVerifiedCeph3dPhantom(primaryFile.name, digest);
    const skull = examples.find(({ files, automation }) =>
      Boolean(automation?.parameters?.landmarksJson)
      && primaryFile.name === files[0].name
      && digest === files[0].sha256,
    );
    const noMandible = skull?.id === "halle-skull-bone";
    volState = { file: primaryFile, vol, sha256: digest, verified, skull };
    landmarks = verified ? structuredClone((await generateCeph3dPhantom()).landmarks) : {};
    landmarkSource = verified ? "example-reference" : "user-placed";
    if (skull) {
      landmarks = JSON.parse(skull.automation.parameters.landmarksJson);
      landmarkSource = "example-estimated";
    }

    const infoSuffix = skull ? (noMandible ? " · estimated guides · no mandible" : " · estimated guides") : "";
    ws.setFileInfo("cbctFileInfo", "cbctDropZone", `${primaryFile.name} (${vol.dims.join("×")})${infoSuffix}`);
    ws.syncCommittedFiles("cbctInput", fileList);

    ws.clearRun({ resetView: false });
    populateLandmarkSelect();
    const mid = updateSliderForPlane();
    ws.setEmptyStateHidden(true);
    mprViewer.setVolume(vol, { notify: false, slices: { [$("activePlane").value]: mid } });
    ws.progress.setProgress(0);
    for (const w of vol.warnings || []) {
      ws.logLine(w, "warn");
    }
    const warnSuffix = vol.warnings?.length ? ` · ${vol.warnings[0]}` : "";
    if (skull) {
      ws.status(
        (noMandible
          ? "Review the estimated cranial guides. The specimen has no mandible."
          : "Review the estimated 3D cephalometric guides.") + warnSuffix,
      );
    } else {
      ws.status(
        (verified
          ? `${primaryFile.name} loaded with verified example 3D landmarks`
          : `${primaryFile.name} loaded — click MPR slices to place 3D landmarks`) + warnSuffix,
      );
    }
  } catch (err) {
    ws.syncCommittedFiles("cbctInput", volState ? [volState.file] : [], { cancelPending: true });
    ws.progress.reset();
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (loading === controller) loading = null;
    $("runButton").disabled = !volState;
    ws.progress.stopTimer();
    ws.progress.setCancellable(false);
  }
}

function runAnalysis(signal) {
  signal?.throwIfAborted();
  if (!volState || loading) throw new Error("Load a dental CBCT volume before computing.");
  ws.progress.begin("Computing 3D cephalometry…");
  try {
    const result = computeCeph3dAnalysis({
      volumeMeta: { dims: volState.vol.dims, spacing: volState.vol.spacing },
      landmarks,
      isVerifiedPhantom: volState.verified,
      landmarkSource,
      volumeWarnings: volState.vol.warnings || [],
    });
    const frame = buildAnatomicalFrame3d(landmarks);
    ws.setRun({ result, frame, files: null });
    mprViewer.render();
    const pngBytes = canvasToPngBytes($("canvas"));
    const reportPayload = buildCeph3dReportJson(result, {
      cbct: { name: volState.file.name, sha256: volState.sha256 },
    });
    const csvText = buildCeph3dCsv(result);
    const { files } = buildDentalOutputs([
      { role: "snapshot", description: "3D CBCT cephalometry MPR view (PNG)", filename: "ceph-3d-view.png", kind: "png", content: pngBytes },
      { role: "provenance", description: "3D cephalometry report (JSON)", filename: "ceph-3d-report.json", kind: "json", content: reportPayload },
      { role: "metrics", description: "3D cephalometry metrics (CSV)", filename: "ceph-3d-metrics.csv", kind: "csv", content: csvText },
    ]);

    const done = result.sagittal.anbDeg !== null
      ? `Ceph 3D ready · ANB ${result.sagittal.anbDeg.toFixed(1)}° · Menton ${result.asymmetry.mentonDeviationMm ?? "—"} mm`
      : `Ceph 3D ready · ${result.provenanceStatus.placedCount} landmarks placed`;
    return ws.publishRun(
      { result, frame, files },
      {
        files,
        provenance: reportPayload,
        renderReport: (el) => renderCeph3dReport(el, result, volState.file.name),
        statusMessage: done,
      },
    );
  } catch (err) {
    ws.progress.reset();
    ws.status(err.message, true);
    throw err;
  }
}

ws.bindFileInput("cbctInput", (files) => loadCbctFiles(files), {
  dropZone: "cbctDropZone",
  onDropError: (err) => ws.status(err.name === "AbortError" ? "Loading cancelled" : err.message, err.name !== "AbortError"),
});

$("activePlane").addEventListener("change", () => {
  const mid = updateSliderForPlane();
  mprViewer.setSlice($("activePlane").value, mid);
});
$("sliceSlider").addEventListener("input", () => {
  const idx = Number($("sliceSlider").value);
  $("sliceValue").textContent = `${idx} / ${$("sliceSlider").max}`;
  mprViewer.setSlice($("activePlane").value, idx);
});
$("activeLandmark").addEventListener("change", () => mprViewer.render());
$("runButton").addEventListener("click", () => {
  if (volState && !loading) {
    try { runAnalysis(); } catch { /* reported */ }
  }
});

ws.registerAutomation(
  {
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
        mprViewer.render();
      }
      return runAnalysis(signal);
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

populateLandmarkSelect();

export default ws.exports();
