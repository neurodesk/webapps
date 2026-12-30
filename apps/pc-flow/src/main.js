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

function computeActiveParameters() {
  const hasRoi = !document.getElementById("maskFiles")?.hidden;
  const active = ["phaseEncoding", "vencCmS", "backgroundOrder", "unwrapAliasing", "rrIntervalMs"];
  if (!hasRoi) {
    active.push("vesselThresholdPct", "minVesselAreaMm2");
  }
  return active;
}

function inputRequirements() {
  return {
    activeRoles: ["phase", "magnitude", "mask"],
    requiredRoles: ["phase"],
    activeParameters: computeActiveParameters(),
  };
}

function isPositiveDecimal(raw) {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return false;
  const n = Number(text);
  return Number.isFinite(n) && n > 0;
}

function syncVisibleControls() {
  const hasRoi = !document.getElementById("maskFiles")?.hidden;
  const hasMag = !document.getElementById("magnitudeFiles")?.hidden;
  const bgOrder = document.getElementById("backgroundOrder")?.value ?? "linear";
  const unwrapOn = (document.getElementById("unwrapAliasing")?.value ?? "off") === "on";

  for (const id of ["vesselThresholdPct", "minVesselAreaMm2"]) {
    const el = fieldOf(id);
    if (el && el.hidden !== hasRoi) el.hidden = hasRoi;
  }

  const runBtn = document.getElementById("runButton");
  if (runBtn && !runBtn.disabled) {
    const validVenc = isPositiveDecimal(document.getElementById("vencCmS")?.value);
    const missingMagForOptions = !hasMag && (bgOrder !== "none" || unwrapOn);
    if ((!hasMag && !hasRoi) || !validVenc || missingMagForOptions) {
      runBtn.disabled = true;
    }
  }
}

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
  log: createConsole({ id: "technicalLog", resizable: true }),
});

const recordUserParamEdit = (event) => {
  if (!applyingParamsSnapshot && pendingRestoreEditedParams && event.target?.id) {
    pendingRestoreEditedParams.add(event.target.id);
  }
  syncVisibleControls();
};
document.getElementById("taskSection").addEventListener("input", recordUserParamEdit);
document.getElementById("taskSection").addEventListener("change", recordUserParamEdit);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
for (const id of ["phaseFiles", "magnitudeFiles", "maskFiles"]) {
  const el = document.getElementById(id);
  if (el) {
    new MutationObserver(syncVisibleControls).observe(el, {
      attributes: true,
      attributeFilter: ["hidden"],
    });
  }
}
const runBtnEl = document.getElementById("runButton");
if (runBtnEl) {
  new MutationObserver(syncVisibleControls).observe(runBtnEl, {
    attributes: true,
    attributeFilter: ["disabled"],
  });
}
new MutationObserver(syncVisibleControls).observe(document.getElementById("statusText"), {
  childList: true,
  characterData: true,
  subtree: true,
});

// Mark companion slots as kind="mask" so whole-page drops route to the primary phase series.
for (const role of ["magnitude", "mask"]) {
  const host = document.getElementById(`${role}Input`)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Synchronize primary phase series, companion magnitude/ROI files, and VENC/encoding across Clear / Replace / Undo.
const ALL_ROLES = ["phase", "magnitude", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    isPrimary: role === "phase",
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
let prevParamsBeforeBatch = null;
let undoParamsSnapshot = null;
let autoClearing = false;
let restoringUndo = false;
let exampleActive = false;
const replayingInputs = new Set();
let restoreToken = 0;
let applyingParamsSnapshot = false;
let pendingRestoreEditedParams = null;

const PARAM_IDS = [
  "phaseEncoding",
  "vencCmS",
  "backgroundOrder",
  "unwrapAliasing",
  "rrIntervalMs",
  "vesselThresholdPct",
  "minVesselAreaMm2",
];

function readParamsSnapshot() {
  const snap = {};
  for (const id of PARAM_IDS) {
    const el = document.getElementById(id);
    if (el) snap[id] = el.value;
  }
  return snap;
}

function applyParamsSnapshot(snap, skipIds = null) {
  if (!snap) return;
  applyingParamsSnapshot = true;
  try {
    for (const [id, value] of Object.entries(snap)) {
      if (skipIds?.has(id)) continue;
      const el = document.getElementById(id);
      if (el && value !== undefined && el.value !== value) {
        el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  } finally {
    applyingParamsSnapshot = false;
  }
  syncVisibleControls();
}

function resetPrimaryAcquisitionState() {
  const resets = [
    ["phaseEncoding", "cm_s"],
    ["vencCmS", ""],
    ["rrIntervalMs", "1000"],
  ];
  for (const [id, val] of resets) {
    const el = document.getElementById(id);
    if (el && el.value !== val) {
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  syncVisibleControls();
}

function replayInputFiles(input, files) {
  if (!input || !files?.length) return;
  const dt = new DataTransfer();
  for (const file of files) dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function restoreExampleAfterCompanionEdit(touchedSet, hadBeforeSet, prevFilesMap, prevParams, editedParams = null) {
  exampleActive = false;
  const token = ++restoreToken;
  replayingInputs.clear();
  for (const { field: otherField, input: otherInput } of ALL_ROLES) {
    if (!touchedSet.has(otherField) && hadBeforeSet.has(otherField)) {
      const files = prevFilesMap.get(otherInput) ?? [];
      if (files.length) {
        replayingInputs.add(otherInput);
        replayInputFiles(otherInput, files);
      }
    }
  }
  if (token === restoreToken) applyParamsSnapshot(prevParams, editedParams);
  queueMicrotask(() => {
    if (token === restoreToken) applyParamsSnapshot(prevParams, editedParams);
    if (pendingRestoreEditedParams === editedParams) pendingRestoreEditedParams = null;
  });
}

// Withdraw any pending Undo snapshot once analysis begins so Undo can never restore
// stale VENC/encoding onto a replacement scan while the workspace rejects file rollbacks.
document.getElementById("runButton")?.addEventListener(
  "click",
  () => {
    undoParamsSnapshot = null;
    document.querySelector(".nd-status-undo")?.remove();
  },
  true
);

document.getElementById("status").addEventListener(
  "click",
  (event) => {
    if (event.target?.closest?.(".nd-status-undo") && undoParamsSnapshot) {
      const cancelBtn = document.getElementById("cancelButton");
      if (cancelBtn && !cancelBtn.hidden) {
        return;
      }
      const snap = undoParamsSnapshot;
      undoParamsSnapshot = null;
      restoringUndo = true;
      setTimeout(() => {
        applyParamsSnapshot(snap);
        restoringUndo = false;
      }, 0);
    }
  },
  true
);

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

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
    exampleActive = true;
    syncVisibleControls();
  };
}

for (const { isPrimary, input, field, filesInfo, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
    // Capture phase runs before workspace.js's clear.onclick (and its microtask checkpoint),
    // preserving loaded files and example parameters before workspace.js clears inputs.
    clearBtn.addEventListener(
      "click",
      () => {
        const wasExampleActive = exampleActive;
        const hadBefore = new Set(
          ALL_ROLES.filter(
            (r) => (r.filesInfo && !r.filesInfo.hidden) || (trackedFiles.get(r.input)?.length ?? 0) > 0
          ).map((r) => r.field)
        );
        const prevFiles = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
        const prevParams = readParamsSnapshot();
        trackedFiles.set(input, []);
        if (autoClearing) return;
        reportInputFiles(input, [], { cancelPending: true });
        if (isPrimary) {
          exampleActive = false;
          undoParamsSnapshot = null;
          pendingRestoreEditedParams = null;
          resetPrimaryAcquisitionState();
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
        } else if (wasExampleActive) {
          const editedParams = new Set();
          pendingRestoreEditedParams = editedParams;
          setTimeout(() => {
            restoreExampleAfterCompanionEdit(new Set([field]), hadBefore, prevFiles, prevParams, editedParams);
          }, 0);
        }
      },
      true
    );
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

  const entry = ALL_ROLES.find((r) => r.field === field);
  const isReplayingThisInput = Boolean(entry && replayingInputs.has(entry.input));
  if (isReplayingThisInput) {
    replayingInputs.delete(entry.input);
  }
  if (restoringUndo || isReplayingThisInput) {
    if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
      event.detail.files
        .then((files) => {
          if (Array.isArray(files) && files.length) {
            trackedFiles.set(entry.input, [...files]);
            reportInputFiles(entry.input, files);
          }
        })
        .catch(() => {});
    }
    return;
  }

  // Any real user file event cancels pending companion-replay parameter re-application.
  restoreToken += 1;
  pendingRestoreEditedParams = null;
  replayingInputs.clear();

  if (!batchPending) {
    batchPending = true;
    loadedBeforeBatch = new Set(
      ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field)
    );
    const prevFileTextBeforeBatch = new Map(
      ALL_ROLES.map((r) => [r.input, (r.filesInfo?.textContent ?? "").trim()])
    );
    prevFilesBeforeBatch = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
    prevParamsBeforeBatch = readParamsSnapshot();
    const pendingPromise = event.detail?.files;
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const prevParams = prevParamsBeforeBatch;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      prevParamsBeforeBatch = null;
      batchPending = false;

      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));

      if (exampleState !== "loading" && replacedPrimary) {
        exampleActive = false;
        const prevPrimary = prevFiles.get(primary.input) ?? [];
        const displayedPrimary = prevFileTextBeforeBatch.get(primary.input) ?? "";
        const trackedMatchesDisplayed =
          prevPrimary.length > 0 && prevPrimary.map((f) => f.name).join(", ") === displayedPrimary;
        undoParamsSnapshot = trackedMatchesDisplayed ? prevParams : null;
        resetPrimaryAcquisitionState();
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              if (!restoringUndo && !exampleActive) resetPrimaryAcquisitionState();
            });
          })
          .catch(() => {});
        // Only offer Undo when tracked files match the active acquisition (never after an external automation swap).
        if (trackedMatchesDisplayed && !document.querySelector(".nd-status-undo")) {
          primary.input.dispatchEvent(
            new CustomEvent("nd-slot-drop", {
              bubbles: true,
              detail: { previousFiles: prevPrimary },
            })
          );
        } else if (!trackedMatchesDisplayed) {
          document.querySelector(".nd-status-undo")?.remove();
        }
        autoClearing = true;
        try {
          for (const { field: otherField, input: otherInput, clearBtn } of ALL_ROLES) {
            if (!touched.has(otherField) && hadBefore.has(otherField) && clearBtn) {
              clearBtn.click();
              trackedFiles.set(otherInput, []);
              reportInputFiles(otherInput, [], { restoreWithUndo: trackedMatchesDisplayed });
            }
          }
        } finally {
          autoClearing = false;
        }
      } else if (
        exampleState !== "loading" &&
        exampleActive &&
        !replacedPrimary &&
        primary &&
        hadBefore.has(primary.field)
      ) {
        const editedParams = new Set();
        pendingRestoreEditedParams = editedParams;
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              restoreExampleAfterCompanionEdit(touched, hadBefore, prevFiles, prevParams, editedParams);
            });
          })
          .catch(() => {});
      }
      syncVisibleControls();
    });
  }
  touchedFields.add(field);

  if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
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
