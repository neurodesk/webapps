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

const usesBaseline = ({ params }) => params.signalMode === "spgr" || params.signalMode === "relative";
const usesSpgr = ({ params }) => params.signalMode === "spgr";
const usesAif = ({ params }) => params.model !== "iAUC";
const usesParker = (ctx) => usesAif(ctx) && ctx.params.aifSource === "parker";
const usesTofts = ({ params }) => params.model === "ExtendedTofts" || params.model === "Tofts";
const usesPatlak = ({ params }) => params.model === "Patlak";
const usesIauc = ({ params }) => params.model === "iAUC";

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  visibleWhen: {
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
  },
  scanParameters: { dce: ["trMs", "flipAngleDeg"] },
  sidecarParameters: (_role, metadata) => spgrSettings(metadata),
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
