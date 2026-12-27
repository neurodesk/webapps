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

const MTSAT_PARAMETERS = [
  "mode",
  "mtFlipDeg",
  "mtTrMs",
  "pdFlipDeg",
  "pdTrMs",
  "t1FlipDeg",
  "t1TrMs",
  "angleApprox",
  "b1Units",
  "b1CorrectionModel",
  "b1Factor",
];

function inputRequirements(params) {
  if (params?.mode === "mtr") {
    return {
      activeRoles: ["mtw", "pdw", "mask"],
      requiredRoles: ["mtw", "pdw"],
      activeParameters: ["mode"],
    };
  }
  return {
    activeRoles: ["mtw", "pdw", "t1w", "b1map", "mask"],
    requiredRoles: ["mtw", "pdw", "t1w"],
    activeParameters: MTSAT_PARAMETERS,
  };
}

function syncVisibleControls() {
  const isMtsat = document.getElementById("mode").value !== "mtr";
  for (const id of MTSAT_PARAMETERS.slice(1)) {
    const field = fieldOf(id);
    if (field) field.hidden = !isMtsat;
  }
  const advanced = document.getElementById("advancedSettings");
  if (advanced) advanced.hidden = !isMtsat;
}

// Keep B1+ correction factor aligned when user explicitly switches Helms (0.4) <-> Lipp (1.2).
document.getElementById("b1CorrectionModel").addEventListener("change", (event) => {
  const factorInput = document.getElementById("b1Factor");
  if (!factorInput) return;
  const val = factorInput.valueAsNumber;
  if (event.target.value === "lipp" && Math.abs(val - 0.4) < 1e-6) {
    factorInput.value = "1.2";
  } else if (event.target.value === "helms" && Math.abs(val - 1.2) < 1e-6) {
    factorInput.value = "0.4";
  }
});

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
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
  companionRoles: ["b1map", "mask"],
  scanParameters: {
    mtw: ["mtFlipDeg", "mtTrMs"],
    pdw: ["pdFlipDeg", "pdTrMs"],
    t1w: ["t1FlipDeg", "t1TrMs"],
    b1map: ["b1Units"],
  },
  sidecarParameters(role, metadata) {
    const prefix = { mtw: "mt", pdw: "pd", t1w: "t1" }[role];
    if (!prefix) return {};
    const trMs = metadata.RepetitionTimeMs ??
      (Number.isFinite(metadata.RepetitionTime) ? metadata.RepetitionTime * 1000 : undefined);
    return { [prefix + "FlipDeg"]: metadata.FlipAngle, [prefix + "TrMs"]: trMs };
  },
  makeWorker: () => new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
    name: document.getElementById("mode").value,
  }),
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

// Mark secondary contrast and auxiliary slots kind="mask" so whole-page drops never
// silently assign a scan to the wrong contrast role (each slot still accepts its own
// file picker or a direct drop onto that field).
for (const inputId of ["pdwInput", "t1wInput", "b1mapInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Clear stale paired volumes whenever ANY already-loaded primary contrast (MTw, PDw, or T1w)
// is replaced manually, while preserving files supplied in the same drop, Undo replay, or example.
const ALL_ROLES = ["mtw", "pdw", "t1w", "b1map", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    isContrast: role === "mtw" || role === "pdw" || role === "t1w",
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
      if (!autoClearing) reportInputFiles(input, []);
    });
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  // Keep pageDrop's Undo snapshot informed for all field picks/direct drops (including kind="mask" slots).
  const entry = ALL_ROLES.find((r) => r.field === field);
  if (entry && entry.role !== "mtw" && event.detail?.files && typeof event.detail.files.then === "function") {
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
      const exampleState = document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state");
      const replacedContrast = ALL_ROLES.some(
        (r) => r.isContrast && hadBefore.has(r.field) && touched.has(r.field)
      );
      if (exampleState !== "loading" && replacedContrast) {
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
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
