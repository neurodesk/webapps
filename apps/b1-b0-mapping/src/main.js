import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { fieldMapSettings } from "@neurodesk/b1-b0-mapping";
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

function inputRequirements(params) {
  const mode = params?.mode ?? "b1_afi";
  if (mode === "b1_afi") {
    return {
      activeRoles: ["primary", "secondary", "mask"],
      requiredRoles: ["primary"],
      activeParameters: ["mode", "nominalFlipDeg", "tr1Ms", "tr2Ms", "maskThresholdFraction", "smoothingFwhmMm"],
    };
  }
  if (mode === "b1_dam") {
    return {
      activeRoles: ["primary", "secondary", "mask"],
      requiredRoles: ["primary"],
      activeParameters: ["mode", "nominalFlipDeg", "maskThresholdFraction", "smoothingFwhmMm"],
    };
  }
  if (mode === "b1_bloch_siegert") {
    const isPair = (params?.bsPhaseInput ?? "pair") === "pair";
    return {
      activeRoles: isPair ? ["primary", "secondary", "magnitude", "mask"] : ["primary", "magnitude", "mask"],
      requiredRoles: ["primary"],
      activeParameters: [
        "mode",
        "bsPhaseInput",
        "bsPolarity",
        "bsConstantRadPerUt2",
        "nominalB1Ut",
        "phaseUnits",
        "unwrapMethod",
        "maskThresholdFraction",
        "smoothingFwhmMm",
      ],
    };
  }
  return {
    activeRoles: ["primary", "secondary", "magnitude", "mask"],
    requiredRoles: ["primary"],
    activeParameters: [
      "mode",
      "deltaTeMs",
      "fieldStrengthT",
      "phaseUnits",
      "unwrapMethod",
      "maskThresholdFraction",
      "smoothingFwhmMm",
    ],
  };
}

const MODE_LABELS = {
  b1_afi: {
    primary: "AFI TR1 volume (or 4D TB1AFI)",
    secondary: "AFI TR2 volume (omit if 4D)",
  },
  b1_dam: {
    primary: "DAM α volume (or 4D TB1DAM)",
    secondary: "DAM 2α volume (omit if 4D)",
  },
  b1_bloch_siegert: {
    primary: "Bloch-Siegert +ω phase (or Δφ)",
    secondary: "Bloch-Siegert -ω phase",
  },
  b0_dual_echo: {
    primary: "B0 phase difference (or echo 1 / 4D)",
    secondary: "Optional echo 2 phase",
  },
};

let savedB0Unwrap = null;

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    secondary: { kind: "mask" },
    magnitude: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  onSync: ({ params }) => {
    const mode = params.mode;
    const labels = MODE_LABELS[mode] ?? MODE_LABELS.b1_afi;
    const pLab = document.getElementById("primaryLabel");
    const sLab = document.getElementById("secondaryLabel");
    if (pLab) pLab.textContent = labels.primary;
    if (sLab) sLab.textContent = labels.secondary;

    // Disallow raw Laplacian unwrapping in Bloch-Siegert mode (removes DC offset needed by sqrt(dphi/2K_BS))
    // while preserving a user's raw Laplacian selection if they return to B0 mode.
    const uwSel = document.getElementById("unwrapMethod");
    const lapOpt = uwSel?.querySelector('option[value="laplacian"]');
    if (lapOpt) {
      if (mode === "b1_bloch_siegert") {
        lapOpt.disabled = true;
        if (uwSel.value === "laplacian") {
          savedB0Unwrap = "laplacian";
          uwSel.value = "none";
        }
      } else {
        lapOpt.disabled = false;
        if (mode === "b0_dual_echo" && savedB0Unwrap === "laplacian" && uwSel.value === "none") {
          uwSel.value = "laplacian";
          savedB0Unwrap = null;
        }
      }
    }
  },
  companions: {
    primaryRoles: ["primary"],
    verifySamePrimary: true,
    clearCompanionsOnPrimaryClear: true,
    syncUndoEmptyChange: true,
    offerUndoOnSlotDrop: true,
    undoParameters: true,
    roleLabels: {
      primary: "primary volume",
      secondary: "secondary volume",
      magnitude: "magnitude",
      mask: "ROI mask",
    },
  },
  scanParameters: {
    primary: ["nominalFlipDeg", "tr1Ms", "tr2Ms", "deltaTeMs", "fieldStrengthT"],
    secondary: ["tr2Ms", "deltaTeMs"],
  },
  pairedParameters: ({ primary, secondary }) => fieldMapSettings(primary, secondary),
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
