import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { APP } from "./config.js";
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
  log: createConsole({ id: "technicalLog", resizable: true }),
});

// Mark auxiliary ROI and AIF mask inputs as kind="mask" so whole-page drops only route to the 4D DSC series.
for (const inputId of ["maskInput", "aifMaskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Clear stale ROI and AIF masks whenever an already-loaded 4D series is replaced manually,
// while preserving companions loaded in the same drop, example, or Undo replay.
const ALL_ROLES = ["image", "mask", "aifMask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    isPrimary: role === "image",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

let batchPending = false;
let touchedFields = new Set();
let loadedBeforeBatch = new Set();
let autoClearing = false;

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

async function tryPopulateTrFromHeader(file) {
  const exampleState = document
    .querySelector("[data-neurodesk-examples]")
    ?.getAttribute("data-example-state");
  if (exampleState === "loading") return;
  if (!file || !/\.nii(\.gz)?$/i.test(file.name)) return;
  try {
    const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
    const header = parseNiftiVolumeHeader(bytes);
    const rawTr = header.pixDims?.[4];
    if (!Number.isFinite(rawTr) || rawTr <= 0) return;
    const timeCode = (header.xyztUnits ?? 0) & 0x38;
    let trSec = null;
    if (timeCode === 8) trSec = rawTr;
    else if (timeCode === 16) trSec = rawTr / 1000;
    else if (timeCode === 24) trSec = rawTr / 1e6;
    else if (timeCode === 0 && rawTr <= 30) trSec = rawTr;
    if (trSec !== null && trSec >= 0.05 && trSec <= 30) {
      const trEl = document.getElementById("trSec");
      if (trEl) trEl.value = String(Number(trSec.toFixed(4)));
    }
  } catch {
    // Non-NIfTI or placeholder test files simply keep the current TR field value.
  }
}

for (const { input, field, filesInfo, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (!autoClearing) reportInputFiles(input, [], { cancelPending: true });
    });
  }
  // When pageDrop Undo restores an empty slot (applyFiles(input, [])), nd-file-field ignores
  // change events with files.length === 0. Catch that synthetic empty change in capture phase
  // before nd-file-field clears input.value so Undo cleanly empties the restored slot.
  if (field && input && clearBtn) {
    field.addEventListener(
      "change",
      (event) => {
        if (event.target !== input || event.isTrusted) return;
        if ((input.files?.length ?? 0) === 0 && filesInfo && !filesInfo.hidden) {
          autoClearing = true;
          try {
            clearBtn.click();
          } finally {
            autoClearing = false;
          }
        }
      },
      true,
    );
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  // Report field-drop and picker files for ALL roles (including primary image)
  // so pageDrop's Undo snapshot always restores the full scan + mask + AIF pairing.
  const entry = ALL_ROLES.find((r) => r.field === field);
  if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
    event.detail.files
      .then((files) => {
        if (Array.isArray(files) && files.length) {
          reportInputFiles(entry.input, files);
          if (entry.isPrimary) void tryPopulateTrFromHeader(files[0]);
        }
      })
      .catch(() => {});
  }

  if (!batchPending) {
    batchPending = true;
    loadedBeforeBatch = new Set(
      ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field)
    );
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      batchPending = false;
      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const replacedPrimary = ALL_ROLES.some(
        (r) => r.isPrimary && hadBefore.has(r.field) && touched.has(r.field)
      );
      if (exampleState !== "loading" && replacedPrimary) {
        autoClearing = true;
        try {
          for (const { field: otherField, input: otherInput, clearBtn } of ALL_ROLES) {
            if (!touched.has(otherField) && hadBefore.has(otherField) && clearBtn) {
              clearBtn.click();
              reportInputFiles(otherInput, [], { restoreWithUndo: true });
            }
          }
        } finally {
          autoClearing = false;
        }
      }
      syncVisibleControls();
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
