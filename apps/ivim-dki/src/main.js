import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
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

function syncVisibleControls() {
  const mode = document.getElementById("mode").value;
  const isDki = mode === "dki";
  const isIvim = mode === "ivim";

  const bvecField = fieldOf("bvecSlot");
  if (bvecField) {
    // Keep hidden (not inert) so a dropped .bvec in IVIM mode still routes to #bvecInput
    // instead of falling back to #imageInput; makeModeAwareWorker strips bvec from IVIM runs.
    bvecField.hidden = !isDki;
  }

  const show = {
    dkiEstimator: isDki,
    ivimEstimator: isIvim,
    bSplit: isIvim,
    maxPerfusionFraction: isIvim,
    maxDStar: isIvim,
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
  }
}

// Wrap worker so inactive inputs/parameters (e.g. hidden bvec in IVIM mode) never leak into provenance
function makeModeAwareWorker() {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const rawPost = worker.postMessage.bind(worker);
  worker.postMessage = (message, transfer) => {
    if (message && message.inputs && message.parameters) {
      const mode = message.parameters.mode;
      const filteredInputs = { ...message.inputs };
      const filteredParams = { ...message.parameters };
      if (mode === "ivim") {
        delete filteredInputs.bvec;
        delete filteredParams.dkiEstimator;
      } else {
        delete filteredParams.ivimEstimator;
        delete filteredParams.bSplit;
        delete filteredParams.maxPerfusionFraction;
        delete filteredParams.maxDStar;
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

// Configure host <nd-file-field> attributes so nd-file-field.#sync() permanently preserves
// disjoint gradient routing (.bval vs .bvec) and picker-only mask protection across every run.
const bvalField = document.getElementById("bvalInput")?.closest("nd-file-field");
if (bvalField) {
  bvalField.setAttribute("kind", "gradients");
  bvalField.setAttribute("accept", ".bval,.bvals");
}
const bvecField = document.getElementById("bvecInput")?.closest("nd-file-field");
if (bvecField) {
  bvecField.setAttribute("kind", "gradients");
  bvecField.setAttribute("accept", ".bvec,.bvecs");
}
const maskField = document.getElementById("maskInput")?.closest("nd-file-field");
if (maskField) {
  maskField.setAttribute("kind", "mask");
}

// Clear scan-dependent companions (.bval, .bvec, mask) when replacing an already-loaded primary DWI
// manually, while preserving companions supplied in the same multi-file drop or example load.
const imageField = document.getElementById("imageInput")?.closest("nd-file-field");
const companionRoles = ["bval", "bvec", "mask"].map((role) => ({
  role,
  field: document.getElementById(`${role}Input`)?.closest("nd-file-field"),
  clearBtn: document.getElementById(`${role}Clear`),
}));
const imageFilesInfo = document.getElementById("imageFiles");
let batchPending = false;
let touchedFields = new Set();
let hadImageBeforeBatch = false;

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;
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
        for (const { field: compField, clearBtn } of companionRoles) {
          if (!touched.has(compField) && clearBtn && !clearBtn.hidden) {
            clearBtn.click();
          }
        }
      }
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
