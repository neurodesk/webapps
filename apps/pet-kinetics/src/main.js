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

const paramsSpec = contract.operations.analyze.parameters;
const fieldOf = (id) => document.getElementById(id)?.closest(".nd-field");

function syncVisibleParameters() {
  const model = document.getElementById("model").value;
  const weighting = document.getElementById("weighting").value;
  const k2primeMode = document.getElementById("k2primeMode").value;
  const usesBasis = model === "SRTM" || model === "SRTM2";
  const usesGraphical = model === "LoganRef" || model === "PatlakRef";
  const usesK2prime = model === "SRTM2" || model === "LoganRef";
  const show = {
    weighting: usesBasis,
    halfLifeMin: usesBasis && weighting === "duration-decay",
    tStarMin: usesGraphical,
    k2primeMode: usesK2prime,
    k2prime: usesK2prime && k2primeMode === "fixed",
    theta3Min: usesBasis,
    theta3Max: usesBasis,
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
    if (!visible) {
      const input = document.getElementById(id);
      if (input && paramsSpec[id].type !== "string" && !Number.isFinite(input.valueAsNumber)) {
        input.value = String(paramsSpec[id].default);
      }
    }
  }
}

document.getElementById("taskSection").addEventListener("input", syncVisibleParameters);
document.getElementById("taskSection").addEventListener("change", syncVisibleParameters);

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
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

syncVisibleParameters();
