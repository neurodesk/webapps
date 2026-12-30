import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { createAnalysis, repetitionTimeMs } from "@neurodesk/analysis-workspace";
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

function syncVisibleControls() {
  const mode = document.getElementById("mode").value;
  const isVfa = mode === "vfa";
  const isMolli = mode === "molli";
  const isIrOrMolli = mode === "ir" || isMolli;

  const b1Field = fieldOf("b1mapSlot");
  if (b1Field) b1Field.hidden = !isVfa;

  const show = {
    vfaEstimator: isVfa,
    trMs: isVfa,
    flipAnglesDeg: isVfa,
    b1Units: isVfa,
    inversionTimesMs: isIrOrMolli,
    irDataType: isIrOrMolli,
    t1StarMinMs: isMolli,
    t1StarMaxMs: isMolli,
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
  }
}

// Strip inactive inputs and parameters for the selected mode before posting to the worker
// so hidden controls from another mode cannot fail validation or leak into provenance.
function makeModeAwareWorker() {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module", name: document.getElementById("mode").value });
  const rawPost = worker.postMessage.bind(worker);
  worker.postMessage = (message, transfer) => {
    if (message && message.inputs && message.parameters) {
      const mode = message.parameters.mode;
      const filteredInputs = { ...message.inputs };
      const filteredParams = { ...message.parameters };
      if (mode === "vfa") {
        delete filteredParams.inversionTimesMs;
        delete filteredParams.irDataType;
        delete filteredParams.t1StarMinMs;
        delete filteredParams.t1StarMaxMs;
        if (!filteredInputs.b1map?.length) delete filteredParams.b1Units;
      } else {
        delete filteredInputs.b1map;
        delete filteredParams.vfaEstimator;
        delete filteredParams.trMs;
        delete filteredParams.flipAnglesDeg;
        delete filteredParams.b1Units;
        if (mode === "ir") {
          delete filteredParams.t1StarMinMs;
          delete filteredParams.t1StarMaxMs;
        }
      }
      return rawPost({ ...message, inputs: filteredInputs, parameters: filteredParams }, transfer);
    }
    return rawPost(message, transfer);
  };
  return worker;
}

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
  companionRoles: ["b1map", "mask"],
  scanParameters: {
    image: ["flipAnglesDeg", "inversionTimesMs", "trMs"],
    b1map: ["b1Units"],
  },
  async sidecarParameters(role, metadata, file) {
    if (role !== "image") return {};
    const settings = { trMs: repetitionTimeMs(metadata) };
    const angles = metadata.FlipAngles ?? metadata.FlipAngle;
    if (Array.isArray(angles) && angles.length >= 2 &&
        angles.every((angle) => Number.isFinite(angle) && angle > 0 && angle < 180)) {
      const { frames } = await describeNiftiFile(file);
      if (angles.length === frames) settings.flipAnglesDeg = angles.join(",");
    }
    return settings;
  },
  makeWorker: makeModeAwareWorker,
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

// Mark B1+ map and ROI mask hosts kind="mask" so nd-file-field.#sync() keeps both
// companion inputs excluded from whole-page drop routing (they still accept their own
// file picker or a direct drop onto that field).
for (const inputId of ["b1mapInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Clear scan-dependent companions (B1+ map and ROI mask) when replacing an already-loaded primary
// 4D image manually, while preserving companions supplied in the same drop, Undo replay, or example.
const imageField = document.getElementById("imageInput")?.closest("nd-file-field");
const companionRoles = ["b1map", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    input,
    field: input?.closest("nd-file-field"),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});
const imageFilesInfo = document.getElementById("imageFiles");
let batchPending = false;
let touchedFields = new Set();
let hadImageBeforeBatch = false;
let autoClearingCompanions = false;

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

for (const { input, clearBtn } of companionRoles) {
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (!autoClearingCompanions) reportInputFiles(input, []);
    });
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  // Ignore synthetic input-level nd-files events dispatched for pageDrop.sync.
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  // Keep pageDrop's Undo snapshot informed when a companion is loaded via direct field drop.
  const comp = companionRoles.find((c) => c.field === field);
  if (comp && event.detail?.files && typeof event.detail.files.then === "function") {
    event.detail.files
      .then((files) => {
        if (Array.isArray(files) && files.length) reportInputFiles(comp.input, files);
      })
      .catch(() => {});
  }

  if (!batchPending) {
    batchPending = true;
    hadImageBeforeBatch = Boolean(imageFilesInfo && !imageFilesInfo.hidden);
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadImage = hadImageBeforeBatch;
      touchedFields = new Set();
      batchPending = false;
      const exampleState = document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state");
      if (exampleState !== "loading" && hadImage && touched.has(imageField)) {
        autoClearingCompanions = true;
        try {
          for (const { field: compField, input: compInput, clearBtn } of companionRoles) {
            if (!touched.has(compField) && clearBtn && !clearBtn.hidden) {
              clearBtn.click();
              reportInputFiles(compInput, [], { restoreWithUndo: true });
            }
          }
        } finally {
          autoClearingCompanions = false;
        }
      }
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
