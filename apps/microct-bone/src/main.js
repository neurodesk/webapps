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
  const analysisMode = document.getElementById("analysisMode").value;
  const thresholdMode = document.getElementById("thresholdMode").value;
  const show = {
    thresholdValue: thresholdMode === "manual",
    sliceAxis: analysisMode === "cortical",
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
  }
}

// Wrap worker so hidden inactive parameters do not leak stale edits into run provenance
// while keeping the user's editable control values preserved in the DOM when toggled.
function makeModeAwareWorker() {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const rawPost = worker.postMessage.bind(worker);
  worker.postMessage = (message, transfer) => {
    if (message && message.parameters) {
      const params = { ...message.parameters };
      if (params.thresholdMode !== "manual") delete params.thresholdValue;
      if (params.analysisMode !== "cortical") delete params.sliceAxis;
      return rawPost({ ...message, parameters: params }, transfer);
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

// Set host `kind="mask"` on the optional VOI <nd-file-field> so nd-file-field.#sync()
// preserves data-neurodesk-input="mask" across every disable/enable run lifecycle transition.
const maskEl = document.getElementById("maskInput");
const maskField = maskEl?.closest("nd-file-field");
if (maskField) maskField.setAttribute("kind", "mask");
else if (maskEl) maskEl.dataset.neurodeskInput = "mask";

syncVisibleControls();
