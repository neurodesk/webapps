import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { fieldMapSettings } from "@neurodesk/b1-b0-mapping";
import { APP } from "./config.js";
import { B1B0_ROLE_LABELS, wireB1B0Companions } from "./companion-wiring.js";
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

const ALL_PARAMS = [
  "mode",
  "nominalFlipDeg",
  "tr1Ms",
  "tr2Ms",
  "bsPhaseInput",
  "bsPolarity",
  "bsConstantRadPerUt2",
  "nominalB1Ut",
  "deltaTeMs",
  "fieldStrengthT",
  "phaseUnits",
  "unwrapMethod",
  "maskThresholdFraction",
  "smoothingFwhmMm",
];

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

function syncVisibleControls() {
  const mode = document.getElementById("mode").value;
  const bsPhaseInput = document.getElementById("bsPhaseInput").value;
  const rules = inputRequirements({ mode, bsPhaseInput });
  const activeSet = new Set(rules.activeParameters);
  for (const id of ALL_PARAMS.slice(1)) {
    const el = fieldOf(id);
    if (el) el.hidden = !activeSet.has(id);
  }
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

const log = createConsole({ id: "technicalLog", resizable: true });

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  inputRequirements,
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
  log,
});

// Mark secondary and auxiliary slots kind="mask" so whole-page drops never silently assign
// a scan to the wrong companion role (each slot still accepts its own picker or direct drop).
for (const inputId of ["secondaryInput", "magnitudeInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Keep companions only when the re-picked primary volume is byte-identical;
// clear stale companions (including paired images) for a different file with Undo support and a status/log notice.
const ALL_ROLES = ["primary", "secondary", "magnitude", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: B1B0_ROLE_LABELS[role] ?? role,
    isPrimary: role === "primary",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

let undoParamsSnapshot = null;
let activeParamsSnapshot = null;

function captureParams() {
  const out = {};
  for (const id of ALL_PARAMS) {
    const el = document.getElementById(id);
    if (el) out[id] = el.value;
  }
  return out;
}

function restoreParams(snapshot) {
  if (!snapshot) return;
  for (const [id, value] of Object.entries(snapshot)) {
    const el = document.getElementById(id);
    if (el && el.value !== value) {
      el.value = value;
    }
  }
  syncVisibleControls();
}

document.getElementById("taskSection").addEventListener("change", () => {
  activeParamsSnapshot = captureParams();
});
document.getElementById("taskSection").addEventListener("input", () => {
  activeParamsSnapshot = captureParams();
});

document.getElementById("status").addEventListener(
  "click",
  (event) => {
    const btn = event.target?.closest?.(".nd-status-undo");
    if (btn && undoParamsSnapshot) {
      const snap = undoParamsSnapshot;
      undoParamsSnapshot = null;
      setTimeout(() => {
        restoreParams(snap);
        activeParamsSnapshot = captureParams();
      }, 0);
    }
  },
  true
);

wireB1B0Companions({
  roles: ALL_ROLES,
  inputSection: document.getElementById("inputSection"),
  exampleSelector: document.querySelector("#exampleControl nd-example-selector"),
  isExampleLoading: () =>
    document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state") === "loading",
  log,
  getStatusEl: () => document.getElementById("statusText"),
  onBeforePrimaryReplace: ({ primary, prevPrimaryFiles, wasSlotDrop }) => {
    undoParamsSnapshot = activeParamsSnapshot ? { ...activeParamsSnapshot } : captureParams();
    if (wasSlotDrop && !document.querySelector(".nd-status-undo") && prevPrimaryFiles.length) {
      primary.input.dispatchEvent(
        new CustomEvent("nd-slot-drop", {
          bubbles: true,
          detail: { previousFiles: prevPrimaryFiles },
        })
      );
    }
  },
  onAfterUpdate: () => {
    syncVisibleControls();
    activeParamsSnapshot = captureParams();
  },
});

syncVisibleControls();
