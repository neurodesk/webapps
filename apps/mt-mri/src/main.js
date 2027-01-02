import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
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

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    pdw: { kind: "mask" },
    t1w: { kind: "mask" },
    b1map: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  visibleWhen: {
    advancedSettings: ({ params }) => params.mode !== "mtr",
  },
  companionRoles: ["b1map", "mask"],
  companions: {
    primaryRoles: ["mtw", "pdw", "t1w"],
    clearCompanionsOnPrimaryClear: false,
  },
  scanParameters: {
    mtw: ["mtFlipDeg", "mtTrMs"],
    pdw: ["pdFlipDeg", "pdTrMs"],
    t1w: ["t1FlipDeg", "t1TrMs"],
    b1map: ["b1Units"],
  },
  sidecarParameters(role, metadata) {
    const prefix = { mtw: "mt", pdw: "pd", t1w: "t1" }[role];
    if (!prefix) return {};
    const trMs = repetitionTimeMs(metadata);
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
