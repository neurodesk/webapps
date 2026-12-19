import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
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

const BASE_PARAMETERS = [
  "model",
  "echoSpacingMs",
  "regularization",
  "t2MinMs",
  "t2MaxMs",
  "nT2",
  "spMinMs",
  "spMaxMs",
  "mpMinMs",
  "mpMaxMs",
  "sigmoidWidthMs",
];

function computeActiveParameters(params) {
  const isEpg = (params?.model ?? "epg") === "epg";
  const faMode = params?.flipAngleMode ?? "optimize";
  const reg = params?.regularization ?? "chi2";
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = [...BASE_PARAMETERS];
  if (!hasMask) active.push("maskThresholdPct");
  if (reg === "chi2") active.push("chi2Factor");
  if (isEpg) {
    active.push("flipAngleMode", "t1Ms", "refConAngleDeg");
    if (faMode === "optimize") active.push("minRefAngleDeg");
    else if (faMode === "fixed") active.push("fixedFlipAngleDeg");
    else if (faMode === "b1map") active.push("b1Units");
  }
  return active;
}

function inputRequirements(params) {
  const isEpg = (params?.model ?? "epg") === "epg";
  const needsB1 = isEpg && (params?.flipAngleMode ?? "optimize") === "b1map";
  return {
    activeRoles: needsB1 ? ["image", "b1map", "mask"] : ["image", "mask"],
    requiredRoles: needsB1 ? ["image", "b1map"] : ["image"],
    activeParameters: computeActiveParameters(params),
  };
}

function syncVisibleControls() {
  const model = document.getElementById("model").value;
  const faMode = document.getElementById("flipAngleMode").value;
  const reg = document.getElementById("regularization").value;
  const isEpg = model === "epg";
  const needsB1 = isEpg && faMode === "b1map";
  const hasMask = !document.getElementById("maskFiles")?.hidden;

  const setHidden = (id, hidden) => {
    const field = fieldOf(id);
    if (field && field.hidden !== hidden) field.hidden = hidden;
  };

  setHidden("b1mapInput", !needsB1);
  setHidden("flipAngleMode", !isEpg);
  setHidden("t1Ms", !isEpg);
  setHidden("refConAngleDeg", !isEpg);
  setHidden("minRefAngleDeg", !(isEpg && faMode === "optimize"));
  setHidden("fixedFlipAngleDeg", !(isEpg && faMode === "fixed"));
  setHidden("b1Units", !needsB1);
  setHidden("chi2Factor", reg !== "chi2");
  setHidden("maskThresholdPct", hasMask);
}

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
new MutationObserver(syncVisibleControls).observe(document.getElementById("maskFiles"), {
  attributes: true,
  attributeFilter: ["hidden"],
});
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

// Mark auxiliary B1+ and mask inputs as kind="mask" so whole-page drops only route to the 4D series.
for (const inputId of ["b1mapInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Clear stale B1+ and mask companions whenever an already-loaded 4D series is replaced manually,
// while preserving companions loaded in the same drop, example, or Undo replay.
const ALL_ROLES = ["image", "b1map", "mask"].map((role) => {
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

for (const { input, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (!autoClearing) reportInputFiles(input, [], { cancelPending: true });
    });
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  // Report field-drop and picker files for ALL roles (including the primary 4D series)
  // so pageDrop's Undo snapshot always restores the full scan + B1+ + mask pairing.
  const entry = ALL_ROLES.find((r) => r.field === field);
  if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
    event.detail.files
      .then((files) => {
        if (Array.isArray(files) && files.length) reportInputFiles(entry.input, files);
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
