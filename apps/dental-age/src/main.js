// Dental Age: panoramic dental maturation age estimation (Demirjian 1973, Willems 2001,
// Cameriere 2006 open-apex regression, and Mincer 1993 third-molar reference).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { dist2d } from "@neurodesk/dental-core/geometry2d";
import { blockCanvasInteractionWhileBusy } from "@neurodesk/dental-core/landmarks";
import { resolveThemeCanvasColors } from "@neurodesk/dental-core/mprViewer";
import { generatePediatricOpgPhantom } from "@neurodesk/dental-core/phantomsWave3";
import { encodeRgbaToPng } from "@neurodesk/dental-core/raster";
import { createRadiographViewer } from "@neurodesk/dental-core/viewer2d";
import { loadRadiographFile, mountDentalWorkspace } from "@neurodesk/dental-core/workspace";
import {
  APP,
  DEMIRJIAN_STAGES,
  LATERALITY,
  SettingsError,
  TOOTH_FDIS,
  TOOTH_SPECS,
  apexEdgesFromWidth,
  clinicalSts2dTeeth,
  cloneTeeth,
  defaultTeethForSize,
  isVerifiedClinicalSts2dOpg,
  isVerifiedPediatricPhantom,
  makeToothRecord,
  mergeTeethOverrides,
  readSettings,
  recordTeethJsonReviews,
  summarizeDentalAgeReview,
} from "./config.js";
import { estimateDentalAge } from "./core/dentalAge.js";
import {
  buildViewerLandmarks,
  buildViewerOverlays,
  parsePinId,
  renderDentalAgeReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let cachedPhantom = null;
function getReferencePhantom() {
  if (!cachedPhantom) cachedPhantom = generatePediatricOpgPhantom();
  return cachedPhantom;
}

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by a newer load", "AbortError"), { superseded: true });
}

let input = null;
let teeth = defaultTeethForSize(840, 420);
let reviewedStages = new Set();
let reviewedCalipers = new Set();
let activeFdi = TOOTH_FDIS[0];
let caliperStep = "CROWN";
let loadSeq = 0;

function viewerTokens() {
  const c = resolveThemeCanvasColors(document.documentElement);
  return {
    primary: c.accent || "#22c55e",
    accent: c.info || "#38bdf8",
    warning: c.warn || "#f59e0b",
    muted: c.muted || "#94a3b8",
  };
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Panoramic dental age (Willems, Cameriere & Mincer)",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "radiograph", label: "Radiograph", active: true },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Dental age view",
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }),
  log: createConsole({
    id: "technicalLog",
    resizable: true,
    channels: [
      { id: "analysis", label: "Analysis" },
      { id: "technical", label: "Technical" },
    ],
  }),
  info: createInfoDialog(),
  defaultView: "radiograph",
  channels: true,
  SettingsError,
  advancedSectionId: "thirdMolarSection",
  advancedFields: ["thirdMolarStage", "thirdMolarJaw"],
  reportEmptyMessage: "Estimate dental age to view the report",
  resultViewForStage: (stage) => (stage === "annotated" ? "radiograph" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    await loadFiles(
      async (loadSignal) => {
        const files = await fetchFiles();
        assertCurrent();
        loadSignal.throwIfAborted();
        return files;
      },
      signal,
      { message: `Loading ${example.label}…`, restoreOnError: true, rethrowSuperseded: true },
    );
    assertCurrent();
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) viewer?.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

// Compact 7-tooth staging table (31–37) synchronized with canvas calipers
function buildTeethTable() {
  const tbody = $("teethTableBody");
  tbody.replaceChildren();
  for (const spec of TOOTH_SPECS) {
    const tr = document.createElement("tr");
    tr.dataset.fdi = spec.fdi;

    const idTd = document.createElement("td");
    idTd.className = "dental-tooth-id";
    idTd.textContent = spec.fdi;
    idTd.title = `${spec.fdi} — ${spec.shortName} (click to select active tooth)`;
    idTd.addEventListener("click", () => {
      if (ws.isBusy()) return;
      selectActiveTooth(spec.fdi);
    });

    const stageTd = document.createElement("td");
    const stageSelect = document.createElement("select");
    stageSelect.id = `stage-${spec.fdi}`;
    stageSelect.className = "dental-stage-select";
    stageSelect.setAttribute("aria-label", `Tooth ${spec.fdi} Demirjian stage`);
    for (const s of DEMIRJIAN_STAGES) {
      const opt = document.createElement("option");
      opt.value = s;
      opt.textContent = s;
      stageSelect.append(opt);
    }
    stageSelect.addEventListener("change", () => {
      if (ws.isBusy()) return;
      teeth[spec.fdi].stage = stageSelect.value;
      reviewedStages.add(spec.fdi);
      invalidateRun();
      viewer.render();
    });
    stageTd.append(stageSelect);

    const closedTd = document.createElement("td");
    const closedCb = document.createElement("input");
    closedCb.id = `closed-${spec.fdi}`;
    closedCb.type = "checkbox";
    closedCb.setAttribute("aria-label", `Tooth ${spec.fdi} apex closed`);
    closedCb.addEventListener("change", () => {
      if (ws.isBusy()) return;
      const t = teeth[spec.fdi];
      t.closed = closedCb.checked;
      reviewedCalipers.add(spec.fdi);
      if (t.closed) {
        t.openApexPx = 0;
        t.apexLeft = null;
        t.apexRight = null;
      } else {
        t.openApexPx = t.openApexPx > 0 ? t.openApexPx : 10;
        if (t.crownTip && t.apexCenter) {
          const edges = apexEdgesFromWidth(t.crownTip, t.apexCenter, t.openApexPx);
          t.apexLeft = edges.apexLeft;
          t.apexRight = edges.apexRight;
        }
      }
      syncTeethTable();
      invalidateRun();
      viewer.render();
    });
    closedTd.append(closedCb);

    const lenTd = document.createElement("td");
    const lenInput = document.createElement("input");
    lenInput.id = `length-${spec.fdi}`;
    lenInput.className = "dental-num-input";
    lenInput.type = "number";
    lenInput.min = "0";
    lenInput.step = "0.5";
    lenInput.inputMode = "decimal";
    lenInput.setAttribute("aria-label", `Tooth ${spec.fdi} length in pixels`);
    lenInput.addEventListener("change", () => {
      if (ws.isBusy()) return;
      const val = Number(lenInput.value);
      if (!Number.isFinite(val) || val < 0) {
        syncTeethTable();
        return;
      }
      const t = teeth[spec.fdi];
      t.lengthPx = Number(val.toFixed(2));
      reviewedCalipers.add(spec.fdi);
      if (t.crownTip && t.apexCenter) {
        const dx = t.apexCenter.x - t.crownTip.x;
        const dy = t.apexCenter.y - t.crownTip.y;
        const cur = Math.hypot(dx, dy);
        const ux = cur > 1e-6 ? dx / cur : 0;
        const uy = cur > 1e-6 ? dy / cur : 1;
        t.apexCenter = {
          x: Number((t.crownTip.x + ux * t.lengthPx).toFixed(2)),
          y: Number((t.crownTip.y + uy * t.lengthPx).toFixed(2)),
        };
        if (!t.closed) {
          const edges = apexEdgesFromWidth(t.crownTip, t.apexCenter, t.openApexPx);
          t.apexLeft = edges.apexLeft;
          t.apexRight = edges.apexRight;
        }
      }
      invalidateRun();
      viewer.render();
    });
    lenTd.append(lenInput);

    const openTd = document.createElement("td");
    const openInput = document.createElement("input");
    openInput.id = `open-${spec.fdi}`;
    openInput.className = "dental-num-input";
    openInput.type = "number";
    openInput.min = "0";
    openInput.step = "0.5";
    openInput.inputMode = "decimal";
    openInput.setAttribute("aria-label", `Tooth ${spec.fdi} open apex width in pixels`);
    openInput.addEventListener("change", () => {
      if (ws.isBusy()) return;
      const val = Number(openInput.value);
      if (!Number.isFinite(val) || val < 0) {
        syncTeethTable();
        return;
      }
      const t = teeth[spec.fdi];
      t.openApexPx = Number(val.toFixed(2));
      reviewedCalipers.add(spec.fdi);
      t.closed = t.openApexPx === 0;
      if (t.closed) {
        t.apexLeft = null;
        t.apexRight = null;
      } else if (t.crownTip && t.apexCenter) {
        const edges = apexEdgesFromWidth(t.crownTip, t.apexCenter, t.openApexPx);
        t.apexLeft = edges.apexLeft;
        t.apexRight = edges.apexRight;
      }
      syncTeethTable();
      invalidateRun();
      viewer.render();
    });
    openTd.append(openInput);

    tr.append(idTd, stageTd, closedTd, lenTd, openTd);
    tbody.append(tr);
  }
}

function syncTeethTable() {
  const busy = ws.isBusy();
  for (const spec of TOOTH_SPECS) {
    const t = teeth[spec.fdi];
    const row = $("teethTableBody").querySelector(`tr[data-fdi="${spec.fdi}"]`);
    if (row) row.dataset.active = String(spec.fdi === activeFdi);
    const stageEl = $(`stage-${spec.fdi}`);
    const closedEl = $(`closed-${spec.fdi}`);
    const lenEl = $(`length-${spec.fdi}`);
    const openEl = $(`open-${spec.fdi}`);
    if (!t || !stageEl) continue;
    stageEl.value = t.stage;
    closedEl.checked = Boolean(t.closed);
    lenEl.value = String(Number(t.lengthPx.toFixed(1)));
    openEl.value = t.closed ? "0" : String(Number(t.openApexPx.toFixed(1)));
    stageEl.disabled = busy;
    closedEl.disabled = busy;
    lenEl.disabled = busy;
    openEl.disabled = busy || Boolean(t.closed);
  }
  $("activeTooth").value = activeFdi;
  $("caliperStep").value = caliperStep;
}

function selectActiveTooth(fdi) {
  if (!TOOTH_FDIS.includes(fdi)) return;
  activeFdi = fdi;
  caliperStep = "CROWN";
  syncTeethTable();
  viewer.render();
}

const canvas = $("canvas");
ws.onDestroy(
  blockCanvasInteractionWhileBusy(canvas, ws.isBusy, {
    preventDefault: true,
    blockKeyboard: true,
  }),
);

function updateToothPin(fdi, part, pt, advanceStep = false) {
  const t = teeth[fdi];
  if (!t) return;
  const next = { x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) };

  if (part === "CROWN") {
    t.crownTip = next;
    if (t.apexCenter) t.lengthPx = Number(dist2d(t.crownTip, t.apexCenter).toFixed(2));
    if (advanceStep) caliperStep = "APEX";
  } else if (part === "APEX") {
    const dx = t.apexCenter ? next.x - t.apexCenter.x : 0;
    const dy = t.apexCenter ? next.y - t.apexCenter.y : 0;
    t.apexCenter = next;
    if (t.crownTip) t.lengthPx = Number(dist2d(t.crownTip, t.apexCenter).toFixed(2));
    if (!t.closed && t.apexLeft && t.apexRight) {
      t.apexLeft = { x: Number((t.apexLeft.x + dx).toFixed(2)), y: Number((t.apexLeft.y + dy).toFixed(2)) };
      t.apexRight = { x: Number((t.apexRight.x + dx).toFixed(2)), y: Number((t.apexRight.y + dy).toFixed(2)) };
    }
    if (advanceStep) caliperStep = t.closed ? "CROWN" : "A1";
  } else if (part === "A1") {
    t.closed = false;
    t.apexLeft = next;
    if (!t.apexRight) t.apexRight = { x: next.x, y: next.y };
    t.openApexPx = Number(dist2d(t.apexLeft, t.apexRight).toFixed(2));
    if (advanceStep) caliperStep = "A2";
  } else if (part === "A2") {
    t.closed = false;
    t.apexRight = next;
    if (!t.apexLeft) t.apexLeft = { x: next.x, y: next.y };
    t.openApexPx = Number(dist2d(t.apexLeft, t.apexRight).toFixed(2));
    t.closed = t.openApexPx === 0;
    if (t.closed) {
      t.apexLeft = null;
      t.apexRight = null;
    }
    if (advanceStep) caliperStep = "CROWN";
  }

  activeFdi = fdi;
  reviewedCalipers.add(fdi);
  invalidateRun();
  syncTeethTable();
  updateControls();
}

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () =>
    input
      ? buildViewerLandmarks(teeth, { activeFdi, tokens: viewerTokens() }).map((item) => ({
          ...item,
          template: !reviewedCalipers.has(parsePinId(item.id)?.fdi),
        }))
      : [],
  getOverlays: () =>
    input
      ? buildViewerOverlays(teeth, {
          width: input.width,
          height: input.height,
          activeFdi,
          estimate: ws.getRun()?.estimate ?? null,
          tokens: viewerTokens(),
        })
      : [],
  getActiveLandmarkId: () => (ws.isBusy() ? null : `${activeFdi}_${caliperStep}`),
  onSelectLandmark: (pinId) => {
    if (ws.isBusy()) return;
    const parsed = parsePinId(pinId);
    if (!parsed) return;
    activeFdi = parsed.fdi;
    caliperStep = parsed.part;
    syncTeethTable();
    viewer.render();
  },
  onMoveLandmark: (pinId, pt) => {
    if (ws.isBusy()) return;
    const parsed = parsePinId(pinId);
    if (!parsed) return;
    updateToothPin(parsed.fdi, parsed.part, pt, false);
  },
  onPlacePoint: (pinId, pt) => {
    if (ws.isBusy()) return;
    const parsed = parsePinId(pinId);
    if (!parsed) return;
    updateToothPin(parsed.fdi, parsed.part, pt, true);
  },
  onHover: ({ x, y, intensity }) => {
    if (!input) return;
    const side = x < input.width * 0.5 ? LATERALITY.R.label : LATERALITY.L.label;
    const valText = Number.isFinite(intensity) ? ` · I=${intensity.toFixed(0)}` : "";
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)}${valText} · ${side} · Tooth ${activeFdi}`;
  },
});
ws.onDestroy(() => viewer.destroy());

function formValues() {
  return {
    sex: $("sex").value,
    chronologicalAgeYears: $("chronologicalAge").value,
    thirdMolarStage: $("thirdMolarStage").value,
    thirdMolarJaw: $("thirdMolarJaw").value,
  };
}

function applyFormSettings(settings) {
  $("sex").value = settings.sex;
  $("chronologicalAge").value =
    settings.chronologicalAgeYears !== null ? String(settings.chronologicalAgeYears) : "";
  $("thirdMolarStage").value = settings.thirdMolarStage;
  $("thirdMolarJaw").value = settings.thirdMolarJaw;
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  canvas.setAttribute("aria-busy", String(busy));
  for (const id of [
    "imageInput",
    "sex",
    "chronologicalAge",
    "activeTooth",
    "caliperStep",
    "thirdMolarStage",
    "thirdMolarJaw",
    "windowCenter",
    "windowWidth",
    "invertGray",
  ]) {
    $(id).disabled = busy;
  }
  $("resetCalipersBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput;
  syncTeethTable();
}

function invalidateRun() {
  if (!ws.getRun()) return;
  ws.clearRun();
  ws.progress.setProgress(0);
  ws.status("Inputs changed · estimate dental age to update results");
}

function applyInitialTeethForInput(isVerifiedPhantom, width, height, isClinicalSts2d = false) {
  if (isVerifiedPhantom) {
    const phantom = getReferencePhantom();
    const next = {};
    for (const fdi of TOOTH_FDIS) {
      next[fdi] = makeToothRecord(fdi, phantom.toothMeasurements[fdi]);
    }
    teeth = next;
    reviewedStages = new Set(TOOTH_FDIS);
    reviewedCalipers = new Set(TOOTH_FDIS);
    $("sex").value = phantom.sex;
    $("chronologicalAge").value = String(phantom.chronologicalAgeYears);
    $("thirdMolarStage").value = phantom.thirdMolarStage;
    $("thirdMolarJaw").value = "mandible";
    return true;
  }
  teeth = isClinicalSts2d ? clinicalSts2dTeeth() : defaultTeethForSize(width, height);
  reviewedStages = isClinicalSts2d ? new Set(TOOTH_FDIS) : new Set();
  reviewedCalipers = isClinicalSts2d ? new Set(TOOTH_FDIS) : new Set();
  $("sex").value = "male";
  $("chronologicalAge").value = "";
  $("thirdMolarStage").value = "none";
  $("thirdMolarJaw").value = "mandible";
  return false;
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading panoramic radiograph…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw new Error("Wait for the current estimation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  const seq = ++loadSeq;
  if (ws.isLoading()) {
    ws.abortLoading(makeSupersededError());
  }

  let operation;
  try {
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;

  const checkCurrent = () => {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return false;
    }
    current.throwIfAborted();
    return true;
  };

  try {
    const rawFiles = typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (!checkCurrent()) return;

    const list = Array.from(rawFiles || []);
    if (list.length !== 1) {
      throw new Error(`Choose one panoramic radiograph; this selection has ${list.length} files.`);
    }
    const decoded = await loadRadiographFile(list[0], { signal: current });
    if (!checkCurrent()) return;

    const verifiedPhantom = isVerifiedPediatricPhantom(decoded.file.name, decoded.sha256);
    const isClinicalSts2d = !verifiedPhantom && isVerifiedClinicalSts2dOpg(decoded.file.name, decoded.sha256);
    input = { ...decoded, isVerifiedPhantom: verifiedPhantom, isClinicalSts2d };

    $("windowCenter").value = "0.5";
    $("windowWidth").value = "1";
    $("invertGray").checked = false;

    const usedPhantomTruth = applyInitialTeethForInput(
      verifiedPhantom,
      decoded.width,
      decoded.height,
      isClinicalSts2d,
    );
    activeFdi = TOOTH_FDIS[0];
    caliperStep = "CROWN";
    ws.clearRun();

    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    ws.setEmptyStateHidden(true);
    syncTeethTable();
    viewer.render();
    ws.syncCommittedFiles("imageInput", [input.file]);

    const fmt = input.format.toUpperCase();
    ws.setFileInfo("fileInfo", "dropZone", `${input.file.name} · ${input.width} × ${input.height} · ${fmt}`);
    ws.progress.setProgress(0);
    ws.status(
      usedPhantomTruth
        ? `${input.file.name} loaded with verified synthetic pediatric stages & calipers · ready`
        : `${input.file.name} loaded · stage teeth 31–37 and measure open apices`,
    );
    ws.logLine(
      `Loaded ${input.file.name} (${input.width} × ${input.height}, ${fmt}, sha256 ${input.sha256.slice(0, 12)}…${usedPhantomTruth ? ", verified synthetic pediatric phantom" : ""})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      if (signal?.aborted) throw error;
      return;
    }
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    throw error;
  } finally {
    if (seq === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

function exportAnnotatedPngBytes(teethSnapshot, estimate) {
  const tokens = viewerTokens();
  const snapshotLandmarks = buildViewerLandmarks(teethSnapshot, { activeFdi: null, tokens });
  const snapshotOverlays = buildViewerOverlays(teethSnapshot, {
    width: input?.width ?? 0,
    height: input?.height ?? 0,
    activeFdi: null,
    estimate,
    tokens,
  });
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) return null;
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
}

async function computeDentalAge(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a panoramic radiograph before estimating dental age.");
  const settings = readSettings(rawSettings);
  if (settings.teethJson) {
    teeth = mergeTeethOverrides(teeth, settings.teethJson);
    recordTeethJsonReviews(settings.teethJson, { reviewedStages, reviewedCalipers });
    syncTeethTable();
  }

  const operation = ws.beginOperation("run", `Estimating dental age for ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun();

  const teethSnapshot = cloneTeeth(teeth);
  const inputMeta = {
    name: input.file.name,
    size: input.file.size,
    width: input.width,
    height: input.height,
    format: input.format,
    sha256: input.sha256,
    isVerifiedPhantom: input.isVerifiedPhantom,
  };
  const calibrationSnapshot = input.calibration ? { ...input.calibration } : null;

  try {
    const started = performance.now();
    ws.progress.setProgress(0.35, "Evaluating Willems, Cameriere & Mincer…");
    current.throwIfAborted();

    const estimate = estimateDentalAge({
      sex: settings.sex,
      teeth: teethSnapshot,
      chronologicalAgeYears: settings.chronologicalAgeYears,
      thirdMolarStage: settings.thirdMolarStage,
      thirdMolarJaw: settings.thirdMolarJaw,
    });
    current.throwIfAborted();

    const landmarkReview = summarizeDentalAgeReview({ reviewedStages, reviewedCalipers });
    if (landmarkReview.hasUntouched) {
      estimate.warnings.unshift(landmarkReview.warning);
    }

    ws.progress.setProgress(0.75, "Rendering annotated panoramic PNG…");
    const annotatedBytes = exportAnnotatedPngBytes(teethSnapshot, estimate);
    current.throwIfAborted();

    const { reportPayload, csvText, files } = buildOutputFiles({
      estimate,
      teethSnapshot,
      landmarkReview,
      settings,
      inputMeta,
      calibration: calibrationSnapshot,
      annotatedPngBytes: annotatedBytes,
    });

    const seconds = (performance.now() - started) / 1000;
    const wText = estimate.willems.atMaturityCeiling
      ? `${estimate.willems.ageYears.toFixed(2)} y (saturated)`
      : `${estimate.willems.ageYears.toFixed(2)} y`;
    const cText = `${estimate.cameriere.ageYears.toFixed(2)} y`;
    const done = `${landmarkReview.statusPrefix}Dental age ready · Willems ${wText} · Cameriere ${cText}`;

    const runData = { estimate, teethSnapshot, landmarkReview, settings, reportPayload, csvText, files };
    const result = ws.publishRun(runData, {
      files,
      provenance: reportPayload,
      renderReport: (el, data) => renderDentalAgeReport(el, data, inputMeta.name),
      statusMessage: done,
      analysisLog: `Sex=${estimate.sex} | Willems=${wText} | Cameriere=${cText} (N0=${estimate.cameriere.variables.N0}, s=${estimate.cameriere.variables.s.toFixed(4)}, x5=${estimate.cameriere.variables.x5.toFixed(4)})${estimate.mincer.evaluated ? ` | Mincer ${estimate.mincer.jaw} ${estimate.mincer.stage}=${estimate.mincer.meanYears.toFixed(1)} y` : ""}`,
      warnings: estimate.warnings,
      technicalLog: `Completed estimation in ${seconds.toFixed(2)} s`,
    });
    viewer.render();
    return result;
  } catch (error) {
    ws.clearRun();
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

ws.bindFileInput(
  "imageInput",
  (files) => {
    if (!ws.isRunning()) ws.exampleControl?.cancel();
    return loadFiles(files, undefined, { restoreOnError: true, rethrowSuperseded: false });
  },
  { cancelExample: false },
);

$("activeTooth").addEventListener("change", (event) => selectActiveTooth(event.target.value));
$("caliperStep").addEventListener("change", (event) => {
  caliperStep = event.target.value;
  viewer.render();
});

$("resetCalipersBtn").addEventListener("click", () => {
  if (!input || ws.isBusy()) return;
  applyInitialTeethForInput(
    Boolean(input.isVerifiedPhantom),
    input.width,
    input.height,
    Boolean(input.isClinicalSts2d),
  );
  activeFdi = TOOTH_FDIS[0];
  caliperStep = "CROWN";
  ws.clearRun();
  syncTeethTable();
  updateControls();
  viewer.render();
  ws.status(
    input.isVerifiedPhantom
      ? "Restored verified synthetic pediatric stages & calipers"
      : "Reset tooth calipers to default positions",
  );
});

for (const id of ["sex", "chronologicalAge", "thirdMolarStage", "thirdMolarJaw"]) {
  $(id).addEventListener("change", () => invalidateRun());
}
$("chronologicalAge").addEventListener("input", () => invalidateRun());

function updateDisplayWindow() {
  viewer.setWindowLevel({
    center: Number($("windowCenter").value),
    width: Number($("windowWidth").value),
    inverted: $("invertGray").checked,
  });
}
$("windowCenter").addEventListener("input", updateDisplayWindow);
$("windowWidth").addEventListener("input", updateDisplayWindow);
$("invertGray").addEventListener("change", updateDisplayWindow);

$("resetViewBtn").addEventListener("click", () => {
  $("windowCenter").value = "0.5";
  $("windowWidth").value = "1";
  $("invertGray").checked = false;
  viewer.setWindowLevel({ center: 0.5, width: 1.0, inverted: false });
  viewer.resetView();
});

$("runButton").addEventListener("click", () => {
  void computeDentalAge(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
  estimate: async ({ inputs, parameters = {}, signal }) => {
    const incomingFiles = Array.from(inputs.image || []);
    const sameLoadedInput =
      Boolean(input) && incomingFiles.length === 1 && incomingFiles[0] === input.file;
    if (!sameLoadedInput) {
      await loadFiles(Promise.resolve(incomingFiles), signal, {
        restoreOnError: true,
        rethrowSuperseded: true,
      });
    }
    const currentForm = formValues();
    const merged = readSettings({
      sex: parameters.sex !== undefined ? parameters.sex : currentForm.sex,
      chronologicalAgeYears:
        parameters.chronologicalAgeYears !== undefined
          ? parameters.chronologicalAgeYears
          : currentForm.chronologicalAgeYears,
      thirdMolarStage:
        parameters.thirdMolarStage !== undefined
          ? parameters.thirdMolarStage
          : currentForm.thirdMolarStage,
      thirdMolarJaw:
        parameters.thirdMolarJaw !== undefined
          ? parameters.thirdMolarJaw
          : currentForm.thirdMolarJaw,
      teethJson: parameters.teethJson !== undefined ? parameters.teethJson : "",
    });
    applyFormSettings(merged);
    return computeDentalAge(signal, merged);
  },
});

buildTeethTable();
updateControls();

export default ws.exports({ viewer });
