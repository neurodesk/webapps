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

function inputRequirements() {
  return {
    activeRoles: ["masks", "reference"],
    requiredRoles: ["masks"],
    activeParameters: ["timepoints", "timeUnit", "targetLabels", "minMeasurableMm", "maxTargets"],
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  inputRequirements,
  defaultWhenBlank: ["minMeasurableMm", "maxTargets"],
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

// Mark optional reference slot as auxiliary ("mask" kind in pageDrop) so whole-page drops route
// to the primary longitudinal tumor masks input instead of overwriting the optional reference slot.
const refHost = document.getElementById("referenceInput")?.closest("nd-file-field");
if (refHost) refHost.setAttribute("kind", "mask");

// Synchronize primary longitudinal masks, companion reference anatomy, and study parameters across
// Clear / Replace / Undo / direct automation runs.
const ALL_ROLES = ["masks", "reference"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    isPrimary: role === "masks",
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
let userInitiatedRun = false;
const replayingInputs = new Set();
let restoreToken = 0;

const PARAM_IDS = ["timepoints", "timeUnit", "targetLabels", "minMeasurableMm", "maxTargets"];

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
}

function resetPrimaryStudyState() {
  const resets = [
    ["timepoints", ""],
    ["timeUnit", "days"],
    ["targetLabels", "all"],
    ["minMeasurableMm", "10"],
    ["maxTargets", "5"],
  ];
  for (const [id, val] of resets) {
    const el = document.getElementById(id);
    if (el && el.value !== val) {
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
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
  if (token === restoreToken) applyParamsSnapshot(prevParams);
  queueMicrotask(() => {
    if (token === restoreToken) applyParamsSnapshot(prevParams);
  });
}

let undoPendingCount = 0;
let undoSnapshotToRestore = null;

function finalizeUndoRestore() {
  if (!restoringUndo) return;
  const snap = undoSnapshotToRestore;
  undoSnapshotToRestore = null;
  if (snap) applyParamsSnapshot(snap);
  restoringUndo = false;
  const runBtn = document.getElementById("runButton");
  const primary = ALL_ROLES.find((r) => r.isPrimary);
  if (runBtn && primary?.filesInfo && !primary.filesInfo.hidden) {
    runBtn.disabled = false;
  }
}

document.getElementById("runButton")?.addEventListener(
  "click",
  (event) => {
    if (restoringUndo) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    userInitiatedRun = true;
    undoParamsSnapshot = null;
    document.querySelector(".nd-status-undo")?.remove();
  },
  true
);

const isExampleLoading = () =>
  document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state") === "loading";

const isAnalyzingStatus = () => {
  const txt = (document.getElementById("statusText")?.textContent ?? "").trim();
  return txt.startsWith("Analysing") || txt.startsWith("Computing ") || txt.startsWith("Validating ");
};

const cancelBtnEl = document.getElementById("cancelButton");
if (cancelBtnEl) {
  new MutationObserver(() => {
    if (cancelBtnEl.hidden) {
      userInitiatedRun = false;
    } else if (!isExampleLoading() && isAnalyzingStatus()) {
      undoParamsSnapshot = null;
      document.querySelector(".nd-status-undo")?.remove();
      if (!userInitiatedRun) {
        trackedFiles.clear();
        exampleActive = false;
      }
    }
  }).observe(cancelBtnEl, { attributes: true, attributeFilter: ["hidden"] });
}
const statusTextEl = document.getElementById("statusText");
if (statusTextEl) {
  new MutationObserver(() => {
    if (isExampleLoading()) return;
    if (isAnalyzingStatus()) {
      undoParamsSnapshot = null;
      document.querySelector(".nd-status-undo")?.remove();
      if (!userInitiatedRun) {
        trackedFiles.clear();
        exampleActive = false;
      }
    }
  }).observe(statusTextEl, { childList: true, characterData: true, subtree: true });
}

document.getElementById("status").addEventListener(
  "click",
  (event) => {
    if (event.target?.closest?.(".nd-status-undo") && undoParamsSnapshot) {
      const cancelBtn = document.getElementById("cancelButton");
      if (cancelBtn && !cancelBtn.hidden) return;
      const snap = undoParamsSnapshot;
      undoParamsSnapshot = null;
      undoSnapshotToRestore = snap;
      undoPendingCount = 0;
      restoringUndo = true;
      // Hold Run disabled until BOTH restored file promises AND parameters settle atomically
      const runBtn = document.getElementById("runButton");
      if (runBtn) runBtn.disabled = true;
      applyParamsSnapshot(snap);
      setTimeout(() => {
        if (restoringUndo && undoPendingCount === 0) {
          finalizeUndoRestore();
        }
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
  };
}

for (const { isPrimary, input, field, filesInfo, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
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
          resetPrimaryStudyState();
          queueMicrotask(() => {
            if (!restoringUndo && !exampleActive) resetPrimaryStudyState();
          });
          setTimeout(() => {
            if (!restoringUndo && !exampleActive) resetPrimaryStudyState();
          }, 0);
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
          const myToken = ++restoreToken;
          setTimeout(() => {
            if (myToken !== restoreToken) return;
            restoreExampleAfterCompanionEdit(new Set([field]), hadBefore, prevFiles, prevParams);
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
    const runBtn = document.getElementById("runButton");
    if (restoringUndo && runBtn) runBtn.disabled = true;
    if (entry && event.detail?.files && typeof event.detail.files.then === "function") {
      if (restoringUndo) undoPendingCount += 1;
      event.detail.files
        .then((files) => {
          if (Array.isArray(files) && files.length) {
            trackedFiles.set(entry.input, [...files]);
            reportInputFiles(entry.input, files);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (restoringUndo) {
            undoPendingCount = Math.max(0, undoPendingCount - 1);
            if (undoPendingCount === 0) {
              queueMicrotask(() => {
                if (restoringUndo && undoPendingCount === 0) finalizeUndoRestore();
              });
            }
          }
        });
    }
    return;
  }

  restoreToken += 1;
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
        // Trust stored File objects (trackedFiles is cleared on external automation runs) rather than
        // matching truncated summary strings like "4 files · frame0.nii …".
        const trackedMatchesDisplayed = prevPrimary.length > 0 && displayedPrimary.length > 0;
        undoParamsSnapshot = trackedMatchesDisplayed ? prevParams : null;
        resetPrimaryStudyState();
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              if (!restoringUndo && !exampleActive) resetPrimaryStudyState();
            });
          })
          .catch(() => {});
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
        const myToken = ++restoreToken;
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              if (myToken !== restoreToken) return;
              restoreExampleAfterCompanionEdit(touched, hadBefore, prevFiles, prevParams);
            });
          })
          .catch(() => {});
      }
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
