// Dental Age: panoramic dental maturation age estimation (Demirjian 1973, Willems 2001,
// Cameriere 2006 open-apex regression, and Mincer 1993 third-molar reference).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./dental-age.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  MAX_RASTER_FILE_BYTES,
  createRadiographViewer,
  decodeRadiographBytes,
  dist2d,
  encodeRgbaToPng,
  generatePediatricOpgPhantom,
  sha256Hex,
} from "@neurodesk/dental-core";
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

const $ = (id) => document.getElementById(id);
const THIRD_MOLAR_FIELDS = new Set(["thirdMolarStage", "thirdMolarJaw"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Panoramic dental age (Willems, Cameriere & Mincer)",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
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
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Lazily cached reference phantom metadata
let cachedPhantom = null;
function getReferencePhantom() {
  if (!cachedPhantom) {
    cachedPhantom = generatePediatricOpgPhantom();
  }
  return cachedPhantom;
}

// Application state
let input = null;
let teeth = defaultTeethForSize(840, 420);
let reviewedStages = new Set();
let reviewedCalipers = new Set();
let activeFdi = TOOTH_FDIS[0];
let caliperStep = "CROWN";
let run = null;
let loading = null;
let running = null;
let loadSeq = 0;
let activeView = "radiograph";

function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function viewerTokens() {
  return {
    primary: token("--nd-color-primary") || "#22c55e",
    accent: token("--nd-color-accent") || "#38bdf8",
    warning: token("--nd-color-warning") || "#f59e0b",
    muted: token("--nd-color-text-muted") || "#94a3b8",
  };
}

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (THIRD_MOLAR_FIELDS.has(error.field)) $("thirdMolarSection").open = true;
    $(error.field)?.focus();
  }
  status(
    error.name === "AbortError" ? "Cancelled" : error.message,
    error.name !== "AbortError",
  );
}

function syncCommittedFiles(cancelPending = false) {
  $("imageInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: input ? [input.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Compact 7-tooth staging table (31–37) synchronized with canvas calipers

function buildTeethTable() {
  const tbody = $("teethTableBody");
  tbody.replaceChildren();
  for (const spec of TOOTH_SPECS) {
    const tr = document.createElement("tr");
    tr.dataset.fdi = spec.fdi;

    const idTd = document.createElement("td");
    idTd.className = "da-tooth-id";
    idTd.textContent = spec.fdi;
    idTd.title = `${spec.fdi} — ${spec.shortName} (click to select active tooth)`;
    idTd.addEventListener("click", () => {
      if (loading || running) return;
      selectActiveTooth(spec.fdi);
    });

    const stageTd = document.createElement("td");
    const stageSelect = document.createElement("select");
    stageSelect.id = `stage-${spec.fdi}`;
    stageSelect.className = "da-stage-select";
    stageSelect.setAttribute("aria-label", `Tooth ${spec.fdi} Demirjian stage`);
    for (const s of DEMIRJIAN_STAGES) {
      const opt = document.createElement("option");
      opt.value = s;
      opt.textContent = s;
      stageSelect.append(opt);
    }
    stageSelect.addEventListener("change", () => {
      if (loading || running) return;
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
      if (loading || running) return;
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
    lenInput.className = "da-num-input";
    lenInput.type = "number";
    lenInput.min = "0";
    lenInput.step = "0.5";
    lenInput.inputMode = "decimal";
    lenInput.setAttribute("aria-label", `Tooth ${spec.fdi} length in pixels`);
    lenInput.addEventListener("change", () => {
      if (loading || running) return;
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
    openInput.className = "da-num-input";
    openInput.type = "number";
    openInput.min = "0";
    openInput.step = "0.5";
    openInput.inputMode = "decimal";
    openInput.setAttribute("aria-label", `Tooth ${spec.fdi} open apex width in pixels`);
    openInput.addEventListener("change", () => {
      if (loading || running) return;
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
  const busy = Boolean(loading || running);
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

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
function blockCanvasEditsWhenBusy(event) {
  if (!loading && !running) return;
  if (event.type === "keydown") {
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}
canvas.addEventListener("pointerdown", blockCanvasEditsWhenBusy, true);
canvas.addEventListener("keydown", blockCanvasEditsWhenBusy, true);

function updateToothPin(fdi, part, pt, advanceStep = false) {
  const t = teeth[fdi];
  if (!t) return;
  const next = { x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) };

  if (part === "CROWN") {
    t.crownTip = next;
    if (t.apexCenter) {
      t.lengthPx = Number(dist2d(t.crownTip, t.apexCenter).toFixed(2));
    }
    if (advanceStep) caliperStep = "APEX";
  } else if (part === "APEX") {
    const dx = t.apexCenter ? next.x - t.apexCenter.x : 0;
    const dy = t.apexCenter ? next.y - t.apexCenter.y : 0;
    t.apexCenter = next;
    if (t.crownTip) {
      t.lengthPx = Number(dist2d(t.crownTip, t.apexCenter).toFixed(2));
    }
    if (!t.closed && t.apexLeft && t.apexRight) {
      t.apexLeft = { x: Number((t.apexLeft.x + dx).toFixed(2)), y: Number((t.apexLeft.y + dy).toFixed(2)) };
      t.apexRight = { x: Number((t.apexRight.x + dx).toFixed(2)), y: Number((t.apexRight.y + dy).toFixed(2)) };
    }
    if (advanceStep) caliperStep = t.closed ? "CROWN" : "A1";
  } else if (part === "A1") {
    t.closed = false;
    t.apexLeft = next;
    if (!t.apexRight) {
      t.apexRight = { x: next.x, y: next.y };
    }
    t.openApexPx = Number(dist2d(t.apexLeft, t.apexRight).toFixed(2));
    if (advanceStep) caliperStep = "A2";
  } else if (part === "A2") {
    t.closed = false;
    t.apexRight = next;
    if (!t.apexLeft) {
      t.apexLeft = { x: next.x, y: next.y };
    }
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
          estimate: run?.estimate ?? null,
          tokens: viewerTokens(),
        })
      : [],
  getActiveLandmarkId: () => (loading || running ? null : `${activeFdi}_${caliperStep}`),
  onSelectLandmark: (pinId) => {
    if (loading || running) return;
    const parsed = parsePinId(pinId);
    if (!parsed) return;
    activeFdi = parsed.fdi;
    caliperStep = parsed.part;
    syncTeethTable();
    viewer.render();
  },
  onMoveLandmark: (pinId, pt) => {
    if (loading || running) return;
    const parsed = parsePinId(pinId);
    if (!parsed) return;
    updateToothPin(parsed.fdi, parsed.part, pt, false);
  },
  onPlacePoint: (pinId, pt) => {
    if (loading || running) return;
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

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) viewer.render();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Estimate dental age to view the report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Controls and results

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated") setView("radiograph");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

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
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;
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
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
  syncTeethTable();
}

function clearRun() {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView("radiograph");
}

function invalidateRun() {
  if (!run) return;
  clearRun();
  progress.setProgress(0);
  status("Inputs changed · estimate dental age to update results");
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

function makeSupersededError() {
  return new DOMException("Superseded by a newer load", "AbortError");
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading (pre-allocation size check BEFORE arrayBuffer + monotonic loadSeq)

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading panoramic radiograph…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (running) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw new Error("Wait for the current estimation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  const seq = ++loadSeq;
  if (loading) {
    const prev = loading;
    loading = null;
    prev.abort(makeSupersededError());
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const release = () => signal?.removeEventListener("abort", onExternalAbort);

  loading = controller;
  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;

  const checkCurrent = () => {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return false;
    }
    current.throwIfAborted();
    return true;
  };

  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (!checkCurrent()) return;

    const list = Array.from(files || []);
    if (list.length !== 1) {
      throw new Error(`Choose one panoramic radiograph; this selection has ${list.length} files.`);
    }
    const [file] = list;
    if (!file || !file.size) throw new Error(`${file?.name || "Input file"} is empty.`);

    // Enforce bounded file size strictly BEFORE allocating file.arrayBuffer().
    if (Number.isFinite(file.size) && file.size > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const buffer = await file.arrayBuffer();
    if (!checkCurrent()) return;

    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const decoded = await decodeRadiographBytes(bytes, file.name);
    if (!checkCurrent()) return;

    const digest = await sha256Hex(bytes);
    if (!checkCurrent()) return;

    // Strict phantom guard: BOTH filename AND SHA-256 must match the pinned example.
    const verifiedPhantom = isVerifiedPediatricPhantom(file.name, digest);
    const isClinicalSts2d = !verifiedPhantom && isVerifiedClinicalSts2dOpg(file.name, digest);

    input = {
      file,
      ...decoded,
      sha256: digest,
      isVerifiedPhantom: verifiedPhantom,
      isClinicalSts2d,
    };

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
    clearRun();

    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    $("emptyState").hidden = true;
    syncTeethTable();
    viewer.render();
    syncCommittedFiles(false);

    const fmt = (input.meta?.format || "image").toUpperCase();
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${fmt}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    status(
      usedPhantomTruth
        ? `${file.name} loaded with verified synthetic pediatric stages & calipers · ready`
        : `${file.name} loaded · stage teeth 31–37 and measure open apices`,
    );
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${fmt}, sha256 ${digest.slice(0, 12)}…${usedPhantomTruth ? ", verified synthetic pediatric phantom" : ""})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      if (signal?.aborted) throw error;
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    release();
    if (loading === controller) {
      loading = null;
    }
    if (seq === loadSeq) {
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Estimation & frozen snapshot output generation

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
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  const settings = readSettings(rawSettings);
  if (settings.teethJson) {
    teeth = mergeTeethOverrides(teeth, settings.teethJson);
    recordTeethJsonReviews(settings.teethJson, { reviewedStages, reviewedCalipers });
    syncTeethTable();
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const release = () => signal?.removeEventListener("abort", onExternalAbort);

  running = controller;
  const current = controller.signal;
  progress.begin(`Estimating dental age for ${input.file.name}…`);
  status(`Estimating dental age for ${input.file.name}…`, false, "technical");
  updateControls();
  progress.setCancellable(true);
  clearRun();

  // Freeze snapshot inputs at Run time
  const teethSnapshot = cloneTeeth(teeth);
  const inputMeta = {
    name: input.file.name,
    size: input.file.size,
    width: input.width,
    height: input.height,
    format: input.meta?.format || "image",
    sha256: input.sha256,
    isVerifiedPhantom: input.isVerifiedPhantom,
  };
  const calibrationSnapshot = input.calibration ? { ...input.calibration } : null;

  try {
    const started = performance.now();
    progress.setProgress(0.35, "Evaluating Willems, Cameriere & Mincer…");
    current.throwIfAborted();

    const estimate = estimateDentalAge({
      sex: settings.sex,
      teeth: teethSnapshot,
      chronologicalAgeYears: settings.chronologicalAgeYears,
      thirdMolarStage: settings.thirdMolarStage,
      thirdMolarJaw: settings.thirdMolarJaw,
    });
    current.throwIfAborted();

    const landmarkReview = summarizeDentalAgeReview({
      reviewedStages,
      reviewedCalipers,
    });
    if (landmarkReview.hasUntouched) {
      estimate.warnings.unshift(landmarkReview.warning);
    }

    progress.setProgress(0.75, "Rendering annotated panoramic PNG…");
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

    run = { estimate, teethSnapshot, landmarkReview, settings, reportPayload, csvText, files };
    renderDentalAgeReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const wText = estimate.willems.atMaturityCeiling
      ? `${estimate.willems.ageYears.toFixed(2)} y (saturated)`
      : `${estimate.willems.ageYears.toFixed(2)} y`;
    const cText = `${estimate.cameriere.ageYears.toFixed(2)} y`;
    const done = `${landmarkReview.statusPrefix}Dental age ready · Willems ${wText} · Cameriere ${cText}`;

    log.log(
      `Sex=${estimate.sex} | Willems=${wText} | Cameriere=${cText} (N0=${estimate.cameriere.variables.N0}, s=${estimate.cameriere.variables.s.toFixed(4)}, x5=${estimate.cameriere.variables.x5.toFixed(4)})${estimate.mincer.evaluated ? ` | Mincer ${estimate.mincer.jaw} ${estimate.mincer.stage}=${estimate.mincer.meanYears.toFixed(1)} y` : ""}`,
      "info",
      "analysis",
    );
    for (const warningMsg of estimate.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(`Completed estimation in ${seconds.toFixed(2)} s`, "info", "technical");
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.reportPayload,
    };
  } catch (error) {
    run = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    release();
    if (running === controller) running = null;
    progress.stopTimer();
    progress.setCancellable(false);
    updateControls();
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and automation

function importFiles(files) {
  if (!running) exampleControl.cancel();
  return loadFiles(files, undefined, { restoreOnError: true }).catch(reportError);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  running?.abort();
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});

$("activeTooth").addEventListener("change", (event) => {
  selectActiveTooth(event.target.value);
});

$("caliperStep").addEventListener("change", (event) => {
  caliperStep = event.target.value;
  viewer.render();
});

$("resetCalipersBtn").addEventListener("click", () => {
  if (!input || loading || running) return;
  applyInitialTeethForInput(
    Boolean(input.isVerifiedPhantom),
    input.width,
    input.height,
    Boolean(input.isClinicalSts2d),
  );
  activeFdi = TOOTH_FDIS[0];
  caliperStep = "CROWN";
  clearRun();
  syncTeethTable();
  updateControls();
  viewer.render();
  status(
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

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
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
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void computeDentalAge(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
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
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasEditsWhenBusy, true);
  canvas.removeEventListener("keydown", blockCanvasEditsWhenBusy, true);
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
  viewer.destroy();
});

buildTeethTable();
updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
