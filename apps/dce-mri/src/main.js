import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { spgrSettings } from "@neurodesk/dce-mri";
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
  const signalMode = document.getElementById("signalMode").value;
  const aifSource = document.getElementById("aifSource").value;
  const usesBaseline = signalMode === "spgr" || signalMode === "relative";
  const usesSpgr = signalMode === "spgr";
  const usesAif = model !== "iAUC";
  const usesParker = usesAif && aifSource === "parker";
  const usesTofts = model === "ExtendedTofts" || model === "Tofts";
  const usesPatlak = model === "Patlak";
  const usesIauc = model === "iAUC";

  const show = {
    skipFrames: usesBaseline,
    baselineFrames: usesBaseline,
    baselineFloor: usesBaseline,
    trMs: usesSpgr,
    flipAngleDeg: usesSpgr,
    t10Ms: usesSpgr,
    relaxivity: usesSpgr,
    aifSource: usesAif,
    hct: usesParker,
    doseScale: usesParker,
    kepMin: usesTofts,
    kepMax: usesTofts,
    patlakStartS: usesPatlak,
    patlakEndS: usesPatlak,
    iaucWindowS: usesIauc,
    minR2: usesAif,
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
    if (!visible) {
      const input = document.getElementById(id);
      if (input && paramsSpec[id].default != null && paramsSpec[id].type !== "string" && !Number.isFinite(input.valueAsNumber)) {
        input.value = String(paramsSpec[id].default);
      }
    }
  }
}

document.getElementById("taskSection").addEventListener("input", syncVisibleParameters);
document.getElementById("taskSection").addEventListener("change", syncVisibleParameters);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleParameters));
new MutationObserver(syncVisibleParameters).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
new MutationObserver(syncVisibleParameters).observe(document.getElementById("statusText"), {
  childList: true,
  characterData: true,
  subtree: true,
});

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  scanParameters: { dce: ["trMs", "flipAngleDeg"] },
  sidecarParameters: (role, metadata) => spgrSettings(metadata),
  makeWorker: () => new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
    name: document.getElementById("signalMode").value,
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

syncVisibleParameters();
