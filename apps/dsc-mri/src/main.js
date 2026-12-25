import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { APP } from "./config.js";
import { readNiftiGrid3d, sameNiftiGrid3d } from "./grid-match.js";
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
let trUserEdited = false;
const svdThresholdEl = document.getElementById("svdThreshold");
const trSecEl = document.getElementById("trSec");
const methodEl = document.getElementById("deconvolutionMethod");
svdThresholdEl.addEventListener("input", () => {
  svdThresholdUserEdited = true;
});
for (const evt of ["input", "change"]) {
  trSecEl.addEventListener(evt, () => {
    trUserEdited = trSecEl.value.trim() !== "";
  });
}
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

// Keep matching-grid ROI and AIF masks when an already-loaded 4D series is replaced manually;
// clear mismatched companions with Undo support and a status notice.
const ROLE_LABELS = { image: "DSC series", mask: "ROI mask", aifMask: "AIF mask" };
const ALL_ROLES = ["image", "mask", "aifMask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: ROLE_LABELS[role] ?? role,
    isPrimary: role === "image",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

const trackedFiles = new Map();
let batchPending = false;
let touchedFields = new Set();
let loadedBeforeBatch = new Set();
let prevFilesBeforeBatch = new Map();
let pendingByField = new Map();
let autoClearing = false;

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

const exampleSelector = document.querySelector("#exampleControl nd-example-selector");
if (exampleSelector?.onLoad) {
  const baseOnLoad = exampleSelector.onLoad;
  exampleSelector.onLoad = async (example, helpers) => {
    let fetched = null;
    await baseOnLoad(example, {
      ...helpers,
      fetchFiles: async () => {
        fetched = await helpers.fetchFiles();
        return fetched;
      },
    });
    trUserEdited = false;
    if (!Array.isArray(fetched)) return;
    const byRole = new Map();
    for (const entry of example.files || []) {
      const file = fetched.find((f) => f.name === entry.name);
      if (file) {
        const list = byRole.get(entry.role) ?? [];
        list.push(file);
        byRole.set(entry.role, list);
      }
    }
    for (const { role, input } of ALL_ROLES) {
      trackedFiles.set(input, byRole.get(role) ?? []);
    }
  };
}

async function tryPopulateTrFromHeader(file) {
  const exampleState = document
    .querySelector("[data-neurodesk-examples]")
    ?.getAttribute("data-example-state");
  if (exampleState === "loading") return;
  if (trUserEdited && trSecEl?.value?.trim() !== "") return;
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
      if (trSecEl && !(trUserEdited && trSecEl.value.trim() !== "")) {
        trSecEl.value = String(Number(trSec.toFixed(4)));
      }
    }
  } catch {
    // Non-NIfTI or placeholder test files simply keep the current TR field value.
  }
}

for (const { isPrimary, input, field, filesInfo, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      trackedFiles.set(input, []);
      if (isPrimary && !autoClearing) trUserEdited = false;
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
    pendingByField.set(field, event.detail.files);
    event.detail.files
      .then((files) => {
        if (Array.isArray(files) && files.length) {
          trackedFiles.set(entry.input, [...files]);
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
    prevFilesBeforeBatch = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const pending = pendingByField;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      pendingByField = new Map();
      batchPending = false;
      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));
      if (exampleState !== "loading" && replacedPrimary) {
        const candidates = ALL_ROLES.filter(
          (r) => !touched.has(r.field) && hadBefore.has(r.field) && r.clearBtn
        );
        if (candidates.length) {
          const primaryPending = pending.get(primary.field);
          void (async () => {
            let newPrimaryFiles = null;
            try {
              newPrimaryFiles = await primaryPending;
            } catch {
              newPrimaryFiles = null;
            }
            const primaryGrid =
              Array.isArray(newPrimaryFiles) && newPrimaryFiles.length
                ? await readNiftiGrid3d(newPrimaryFiles[0])
                : null;
            const clearedLabels = [];
            autoClearing = true;
            try {
              for (const other of candidates) {
                if (!other.filesInfo || other.filesInfo.hidden) continue;
                const compFiles = prevFiles.get(other.input) ?? [];
                const compGrid =
                  primaryGrid && compFiles.length ? await readNiftiGrid3d(compFiles[0]) : null;
                if (sameNiftiGrid3d(primaryGrid, compGrid)) continue;
                other.clearBtn.click();
                trackedFiles.set(other.input, []);
                reportInputFiles(other.input, [], { restoreWithUndo: true });
                clearedLabels.push(other.label);
              }
            } finally {
              autoClearing = false;
            }
            if (clearedLabels.length) {
              const msg = `Cleared ${clearedLabels.join(", ")} (different grid).`;
              log.log(msg, "info");
              setTimeout(() => {
                const statusEl = document.getElementById("statusText");
                if (statusEl && !statusEl.textContent.includes("Cleared ")) {
                  statusEl.textContent = `${statusEl.textContent} · ${msg}`;
                }
              }, 0);
            }
            syncVisibleControls();
          })();
        }
      }
      syncVisibleControls();
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
