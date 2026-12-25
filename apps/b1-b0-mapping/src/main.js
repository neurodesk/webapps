import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog, createViewerToolbar } from "@neurodesk/webapp-components/ui";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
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
  log,
});

// Mark secondary and auxiliary slots kind="mask" so whole-page drops never silently assign
// a scan to the wrong companion role (each slot still accepts its own picker or direct drop).
for (const inputId of ["secondaryInput", "magnitudeInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

async function readNiftiGrid3d(file) {
  if (!file || !/\.nii(\.gz)?$/i.test(file.name ?? "")) return null;
  try {
    const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
    const header = parseNiftiVolumeHeader(bytes);
    const ndim = header.dims?.[0];
    if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) return null;
    const dims = [header.dims[1], header.dims[2], ndim >= 3 ? header.dims[3] : 1];
    if (dims.some((d) => !Number.isInteger(d) || d < 1)) return null;
    if (!Array.isArray(header.affine) || header.affine.length < 3) return null;
    return { dims, affine: header.affine };
  } catch {
    return null;
  }
}

function sameNiftiGrid3d(a, b) {
  if (!a || !b) return false;
  if (a.dims[0] !== b.dims[0] || a.dims[1] !== b.dims[1] || a.dims[2] !== b.dims[2]) return false;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (Math.abs(a.affine[r][c] - b.affine[r][c]) > 1e-4) return false;
    }
  }
  return true;
}

// Keep matching-grid companions when an already-loaded primary volume is replaced manually;
// clear mismatched companions with Undo support and a status notice.
const ROLE_LABELS = { primary: "primary volume", secondary: "secondary volume", magnitude: "magnitude", mask: "ROI mask" };
const ALL_ROLES = ["primary", "secondary", "magnitude", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: ROLE_LABELS[role] ?? role,
    isPrimary: role === "primary",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

const trackedFiles = new Map();
let batchPending = false;
let touchedFields = new Set();
let loadedBeforeBatch = new Set();
let prevFilesBeforeBatch = new Map();
let pendingByField = new Map();
let prevParamsBeforeBatch = null;
let undoParamsSnapshot = null;
let activeParamsSnapshot = null;
let slotDropPending = false;
let autoClearing = false;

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

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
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

// Report loaded example files to pageDrop before nd-example-status="ready" so dropping over
// a loaded example offers Undo restoring all loaded roles and example settings together.
const exampleSelector = document.querySelector("#exampleControl nd-example-selector");
if (exampleSelector?.onLoad) {
  const baseOnLoad = exampleSelector.onLoad;
  exampleSelector.onLoad = async (example, helpers) => {
    let fetched = null;
    await baseOnLoad(example, {
      ...helpers,
      fetchFiles: async () => {
        fetched = await helpers.fetchFiles();
        return fetched;
      },
    });
    if (!Array.isArray(fetched)) return;
    const byRole = new Map();
    for (const entry of example.files || []) {
      const file = fetched.find((f) => f.name === entry.name);
      if (file) {
        const list = byRole.get(entry.role) ?? [];
        list.push(file);
        byRole.set(entry.role, list);
      }
    }
    for (const { role, input } of ALL_ROLES) {
      const group = byRole.get(role) ?? [];
      trackedFiles.set(input, group);
      reportInputFiles(input, group);
    }
    syncVisibleControls();
    activeParamsSnapshot = captureParams();
  };
}

for (const { isPrimary, input, field, filesInfo, clearBtn } of ALL_ROLES) {
  if (isPrimary && field) {
    field.addEventListener(
      "drop",
      () => {
        slotDropPending = true;
      },
      true
    );
  }
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      trackedFiles.set(input, []);
      if (autoClearing) return;
      reportInputFiles(input, [], { cancelPending: true });
      if (isPrimary) {
        autoClearing = true;
        try {
          for (const other of ALL_ROLES) {
            if (!other.isPrimary && other.filesInfo && !other.filesInfo.hidden && other.clearBtn) {
              other.clearBtn.click();
              trackedFiles.set(other.input, []);
              reportInputFiles(other.input, [], { cancelPending: true });
            }
          }
        } finally {
          autoClearing = false;
        }
      }
    });
  }
  if (field && input && clearBtn) {
    field.addEventListener(
      "change",
      (event) => {
        if (event.target !== input || event.isTrusted) return;
        if ((input.files?.length ?? 0) === 0 && filesInfo && !filesInfo.hidden) {
          autoClearing = true;
          try {
            clearBtn.click();
          } finally {
            autoClearing = false;
          }
        }
      },
      true
    );
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  if (!batchPending) {
    batchPending = true;
    loadedBeforeBatch = new Set(ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field));
    prevFilesBeforeBatch = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
    prevParamsBeforeBatch = activeParamsSnapshot ? { ...activeParamsSnapshot } : captureParams();
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const prevParams = prevParamsBeforeBatch;
      const pending = pendingByField;
      const wasSlotDrop = slotDropPending;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      prevParamsBeforeBatch = null;
      pendingByField = new Map();
      slotDropPending = false;
      batchPending = false;

      const exampleState = document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));

      if (exampleState !== "loading" && replacedPrimary) {
        undoParamsSnapshot = prevParams;
        if (wasSlotDrop && !document.querySelector(".nd-status-undo")) {
          const prevPrimary = prevFiles.get(primary.input) ?? [];
          if (prevPrimary.length) {
            primary.input.dispatchEvent(
              new CustomEvent("nd-slot-drop", {
                bubbles: true,
                detail: { previousFiles: prevPrimary },
              })
            );
          }
        }
        const candidates = ALL_ROLES.filter(
          (r) => !touched.has(r.field) && hadBefore.has(r.field) && r.clearBtn
        );
        if (candidates.length) {
          const primaryPending = pending.get(primary.field);
          void (async () => {
            let newPrimaryFiles = null;
            try {
              newPrimaryFiles = await primaryPending;
            } catch {
              newPrimaryFiles = null;
            }
            const primaryGrid =
              Array.isArray(newPrimaryFiles) && newPrimaryFiles.length
                ? await readNiftiGrid3d(newPrimaryFiles[0])
                : null;
            const clearedLabels = [];
            autoClearing = true;
            try {
              for (const other of candidates) {
                if (!other.filesInfo || other.filesInfo.hidden) continue;
                const compFiles = prevFiles.get(other.input) ?? [];
                const compGrid =
                  primaryGrid && compFiles.length ? await readNiftiGrid3d(compFiles[0]) : null;
                if (sameNiftiGrid3d(primaryGrid, compGrid)) continue;
                other.clearBtn.click();
                trackedFiles.set(other.input, []);
                reportInputFiles(other.input, [], { restoreWithUndo: true });
                clearedLabels.push(other.label);
              }
            } finally {
              autoClearing = false;
            }
            if (clearedLabels.length) {
              const msg = `Cleared ${clearedLabels.join(", ")} (different grid).`;
              log.log(msg, "info");
              setTimeout(() => {
                const statusEl = document.getElementById("statusText");
                if (statusEl && !statusEl.textContent.includes("Cleared ")) {
                  statusEl.textContent = `${statusEl.textContent} · ${msg}`;
                }
              }, 0);
            }
            syncVisibleControls();
            activeParamsSnapshot = captureParams();
          })();
        }
      }
      syncVisibleControls();
      activeParamsSnapshot = captureParams();
    });
  }
  touchedFields.add(field);

  const entry = ALL_ROLES.find((r) => r.field === field);
  if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
    pendingByField.set(field, event.detail.files);
    event.detail.files
      .then((files) => {
        if (Array.isArray(files) && files.length) {
          trackedFiles.set(entry.input, [...files]);
          reportInputFiles(entry.input, files);
        }
      })
      .catch(() => {});
  }
});

syncVisibleControls();
