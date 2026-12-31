import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { APP } from "./config.js";
import { DSC_ROLE_LABELS, wireDscCompanions } from "./companion-wiring.js";
import contract from "../automation.json";
import examples from "../examples.json";

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const fieldOf = (id) => document.getElementById(id)?.closest(".nd-field");

function computeActiveParameters(params) {
  const method = params?.deconvolutionMethod ?? "oSVD";
  const baseMode = params?.baselineMode ?? "auto";
  const hasAifMask = !document.getElementById("aifMaskFiles")?.hidden;
  const active = [
    "deconvolutionMethod",
    "leakageCorrection",
    "teMs",
    "trSec",
    "baselineMode",
    "maskThresholdPct",
  ];
  if (method === "oSVD") active.push("oiThreshold");
  else active.push("svdThreshold");
  if (baseMode === "manual") active.push("baselineStart", "baselineEnd");
  if (!hasAifMask) active.push("aifVoxelCount");
  return active;
}

function inputRequirements(params) {
  return {
    activeRoles: ["image", "mask", "aifMask"],
    requiredRoles: ["image"],
    activeParameters: computeActiveParameters(params),
  };
}

let svdThresholdUserEdited = false;
const svdThresholdEl = document.getElementById("svdThreshold");
const trSecEl = document.getElementById("trSec");
const methodEl = document.getElementById("deconvolutionMethod");
svdThresholdEl.addEventListener("input", () => {
  svdThresholdUserEdited = true;
});
methodEl.addEventListener("change", () => {
  if (svdThresholdUserEdited) return;
  if (methodEl.value === "sSVD") svdThresholdEl.value = "0.2";
  else if (methodEl.value === "cSVD") svdThresholdEl.value = "0.15";
});

function syncVisibleControls() {
  const method = methodEl.value;
  const baseMode = document.getElementById("baselineMode").value;
  const hasAifMask = !document.getElementById("aifMaskFiles")?.hidden;

  const setHidden = (id, hidden) => {
    const field = fieldOf(id);
    if (field && field.hidden !== hidden) field.hidden = hidden;
  };

  setHidden("oiThreshold", method !== "oSVD");
  setHidden("svdThreshold", method === "oSVD");
  setHidden("baselineStart", baseMode !== "manual");
  setHidden("baselineEnd", baseMode !== "manual");
  setHidden("aifVoxelCount", hasAifMask);
}

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
const aifMaskFilesEl = document.getElementById("aifMaskFiles");
if (aifMaskFilesEl) {
  new MutationObserver(syncVisibleControls).observe(aifMaskFilesEl, {
    attributes: true,
    attributeFilter: ["hidden"],
  });
}
new MutationObserver(syncVisibleControls).observe(document.getElementById("statusText"), {
  childList: true,
  characterData: true,
  subtree: true,
});

const log = createConsole({ id: "technicalLog", resizable: true });

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  inputRequirements,
  makeWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  toolbar: createViewerToolbar({
    views: [],
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }),
  info: createInfoDialog(),
  log,
});

// Mark auxiliary ROI and AIF mask inputs as kind="mask" so whole-page drops only route to the 4D DSC series.
for (const inputId of ["maskInput", "aifMaskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Keep ROI and AIF masks only when the re-picked primary 4D series is byte-identical;
// clear stale companions for a different file with Undo support and a status/log notice.
const ALL_ROLES = ["image", "mask", "aifMask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: DSC_ROLE_LABELS[role] ?? role,
    isPrimary: role === "image",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

const ALL_PARAMS = Object.keys(contract.operations.analyze.parameters);

function captureParams() {
  const out = {};
  for (const id of ALL_PARAMS) {
    const el = document.getElementById(id);
    if (el) out[id] = el.value;
  }
  return out;
}

function restoreParams(snapshot) {
  if (!snapshot) return;
  for (const [id, value] of Object.entries(snapshot)) {
    const el = document.getElementById(id);
    if (el && el.value !== value) el.value = value;
  }
  syncVisibleControls();
}

async function readHeaderTrSec(file) {
  if (!file || !/\.nii(\.gz)?$/i.test(file.name)) return null;
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const rawTr = header.pixDims?.[4];
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = (header.xyztUnits ?? 0) & 0x38;
  if (timeCode === 8) return rawTr;
  if (timeCode === 16) return rawTr / 1000;
  if (timeCode === 24) return rawTr / 1e6;
  if (timeCode === 0 && rawTr <= 30) return rawTr;
  return null;
}

wireDscCompanions({
  roles: ALL_ROLES,
  inputSection: document.getElementById("inputSection"),
  exampleSelector: document.querySelector("#exampleControl nd-example-selector"),
  isExampleLoading: () =>
    document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state") === "loading",
  log,
  getStatusEl: () => document.getElementById("statusText"),
  trSecEl,
  readHeaderTrSec,
  taskSection: document.getElementById("taskSection"),
  statusContainer: document.getElementById("status"),
  captureParams,
  restoreParams,
  onAfterUpdate: () => {
    syncVisibleControls();
  },
});

syncVisibleControls();
