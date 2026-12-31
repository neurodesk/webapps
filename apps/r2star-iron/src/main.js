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
  const model = document.getElementById("model")?.value ?? "mono_exp";
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = ["echoTimesMs", "model", "licCalibration", "r2MaxS1", "minR2"];
  if (!hasMask) active.push("maskThresholdPct");
  if (model === "truncation") {
    active.push("truncationR2Target", "minEchoes");
  }
  return active;
}

function inputRequirements() {
  return {
    activeRoles: ["image", "mask"],
    requiredRoles: ["image"],
    activeParameters: computeActiveParameters(),
  };
}

function syncVisibleControls() {
  const model = document.getElementById("model")?.value ?? "mono_exp";
  const hasMask = !document.getElementById("maskFiles")?.hidden;

  const thrField = fieldOf("maskThresholdPct");
  if (thrField && thrField.hidden !== hasMask) thrField.hidden = hasMask;

  const isTrunc = model === "truncation";
  for (const id of ["truncationR2Target", "minEchoes"]) {
    const el = fieldOf(id);
    if (el && el.hidden === isTrunc) el.hidden = !isTrunc;
  }

  // Require explicit echo times before enabling Run on personal scans
  const runBtn = document.getElementById("runButton");
  if (runBtn && !runBtn.disabled) {
    const rawTes = (document.getElementById("echoTimesMs")?.value ?? "").trim();
    if (!rawTes) runBtn.disabled = true;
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

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
for (const id of ["imageFiles", "maskFiles"]) {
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

// Mark ROI mask slot as kind="mask" so whole-page drops route to the primary 4D scan.
const maskHost = document.getElementById("maskInput")?.closest("nd-file-field");
if (maskHost) maskHost.setAttribute("kind", "mask");

// Synchronize primary 4D scan, optional ROI mask, echo times, and model across Clear / Replace / Undo.
const ALL_ROLES = ["image", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    isPrimary: role === "image",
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
let slotDropPending = false;
let autoClearing = false;
let restoringUndo = false;
let restoringCompanion = false;
let exampleActive = false;

const PARAM_IDS = [
  "echoTimesMs",
  "model",
  "licCalibration",
  "maskThresholdPct",
  "r2MaxS1",
  "minR2",
  "truncationR2Target",
  "minEchoes",
];

function readParamsSnapshot() {
  const snap = {};
  for (const id of PARAM_IDS) {
    const el = document.getElementById(id);
    if (el) snap[id] = el.value;
  }
  return snap;
}

function applyParamsSnapshot(snap) {
  if (!snap) return;
  for (const [id, value] of Object.entries(snap)) {
    const el = document.getElementById(id);
    if (el && value !== undefined && el.value !== value) {
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  syncVisibleControls();
}

function resetPrimaryAcquisitionState() {
  const teEl = document.getElementById("echoTimesMs");
  if (teEl && teEl.value !== "") {
    teEl.value = "";
    teEl.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const licEl = document.getElementById("licCalibration");
  if (licEl && licEl.value !== "none") {
    licEl.value = "none";
    licEl.dispatchEvent(new Event("change", { bubbles: true }));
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

function restoreExampleAfterCompanionEdit(touchedSet, hadBeforeSet, prevFilesMap, prevParams) {
  exampleActive = false;
  restoringCompanion = true;
  for (const { field: otherField, input: otherInput } of ALL_ROLES) {
    if (!touchedSet.has(otherField) && hadBeforeSet.has(otherField)) {
      const files = prevFilesMap.get(otherInput) ?? [];
      if (files.length) replayInputFiles(otherInput, files);
    }
  }
  queueMicrotask(() => {
    queueMicrotask(() => {
      applyParamsSnapshot(prevParams);
      restoringCompanion = false;
    });
  });
}

// Withdraw any pending Undo snapshot once analysis begins so Undo can never restore
// stale echo times onto a replacement scan while the workspace rejects file rollbacks.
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
      const wasExampleActive = exampleActive;
      const hadBefore = new Set(
        ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field)
      );
      const prevFiles = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
      const prevParams = readParamsSnapshot();
      trackedFiles.set(input, []);
      if (autoClearing) return;
      reportInputFiles(input, [], { cancelPending: true });
      if (isPrimary) {
        exampleActive = false;
        undoParamsSnapshot = null;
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
        queueMicrotask(() => {
          restoreExampleAfterCompanionEdit(new Set([field]), hadBefore, prevFiles, prevParams);
        });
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

  const entry = ALL_ROLES.find((r) => r.field === field);
  if (restoringUndo || restoringCompanion) {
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

  if (!batchPending) {
    batchPending = true;
    loadedBeforeBatch = new Set(
      ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field)
    );
    prevFilesBeforeBatch = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
    prevParamsBeforeBatch = readParamsSnapshot();
    const pendingPromise = event.detail?.files;
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const prevParams = prevParamsBeforeBatch;
      const wasSlotDrop = slotDropPending;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      prevParamsBeforeBatch = null;
      slotDropPending = false;
      batchPending = false;

      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));

      if (exampleState !== "loading" && replacedPrimary) {
        exampleActive = false;
        undoParamsSnapshot = prevParams;
        resetPrimaryAcquisitionState();
        // Offer Undo on page drops, primary slot drops, AND file-picker replacements.
        if (!document.querySelector(".nd-status-undo")) {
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
        autoClearing = true;
        try {
          for (const { field: otherField, input: otherInput, clearBtn } of ALL_ROLES) {
            if (!touched.has(otherField) && hadBefore.has(otherField) && clearBtn) {
              clearBtn.click();
              trackedFiles.set(otherInput, []);
              reportInputFiles(otherInput, [], { restoreWithUndo: true });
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
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              restoreExampleAfterCompanionEdit(touched, hadBefore, prevFiles, prevParams);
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
