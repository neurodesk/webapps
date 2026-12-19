import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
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
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = ["contrast", "timesMs", "model", "dropFirstEcho", "r2Threshold", "minTimeMs", "maxTimeMs"];
  if (!hasMask) active.push("backgroundFraction");
  return active;
}

function inputRequirements() {
  return {
    activeRoles: ["image", "mask", "bone_mask"],
    requiredRoles: ["image"],
    activeParameters: computeActiveParameters(),
  };
}

function syncVisibleControls() {
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const bgField = fieldOf("backgroundFraction");
  if (bgField && bgField.hidden !== hasMask) bgField.hidden = hasMask;

  // Require explicit spin-lock / echo times before enabling Run on personal scans
  const runBtn = document.getElementById("runButton");
  if (runBtn && !runBtn.disabled) {
    const rawTimes = (document.getElementById("timesMs")?.value ?? "").trim();
    if (!rawTimes) runBtn.disabled = true;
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
for (const id of ["imageFiles", "maskFiles", "bone_maskFiles"]) {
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

// Mark cartilage mask and subchondral bone mask as kind="mask" so whole-page drops route to the 4D series.
for (const inputId of ["maskInput", "bone_maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Keep primary 4D scan, cartilage mask, and bone mask synchronized in one Clear / Replace / Undo transaction.
const ALL_ROLES = ["image", "mask", "bone_mask"].map((role) => {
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
let prevTimingBeforeBatch = null;
let undoTimingSnapshot = null;
let slotDropPending = false;
let autoClearing = false;
let restoringUndo = false;
let restoringCompanion = false;
let exampleActive = false;

const TIMING_IDS = ["timesMs", "contrast", "model", "dropFirstEcho"];

function readTimingSnapshot() {
  const snap = {};
  for (const id of TIMING_IDS) {
    const el = document.getElementById(id);
    if (el) snap[id] = el.value;
  }
  return snap;
}

function applyTimingSnapshot(snap) {
  if (!snap) return;
  for (const id of TIMING_IDS) {
    const el = document.getElementById(id);
    if (el && snap[id] !== undefined && el.value !== snap[id]) {
      el.value = snap[id];
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  syncVisibleControls();
}

function clearPrimaryTiming() {
  const timesEl = document.getElementById("timesMs");
  if (timesEl && timesEl.value !== "") {
    timesEl.value = "";
    timesEl.dispatchEvent(new Event("input", { bubbles: true }));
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

function restoreExampleAfterCompanionEdit(touchedSet, hadBeforeSet, prevFilesMap, prevTiming) {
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
      applyTimingSnapshot(prevTiming);
      restoringCompanion = false;
    });
  });
}

document.getElementById("status").addEventListener(
  "click",
  (event) => {
    if (event.target?.closest?.(".nd-status-undo") && undoTimingSnapshot) {
      const snap = undoTimingSnapshot;
      undoTimingSnapshot = null;
      restoringUndo = true;
      setTimeout(() => {
        applyTimingSnapshot(snap);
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
      const prevTiming = readTimingSnapshot();
      trackedFiles.set(input, []);
      if (autoClearing) return;
      reportInputFiles(input, [], { cancelPending: true });
      if (isPrimary) {
        exampleActive = false;
        undoTimingSnapshot = null;
        clearPrimaryTiming();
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
          restoreExampleAfterCompanionEdit(new Set([field]), hadBefore, prevFiles, prevTiming);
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
    prevTimingBeforeBatch = readTimingSnapshot();
    const pendingPromise = event.detail?.files;
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const prevTiming = prevTimingBeforeBatch;
      const wasSlotDrop = slotDropPending;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      prevTimingBeforeBatch = null;
      slotDropPending = false;
      batchPending = false;

      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));

      if (exampleState !== "loading" && replacedPrimary) {
        exampleActive = false;
        undoTimingSnapshot = prevTiming;
        clearPrimaryTiming();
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
      } else if (exampleState !== "loading" && exampleActive && !replacedPrimary && primary && hadBefore.has(primary.field)) {
        Promise.resolve(pendingPromise)
          .then(() => {
            queueMicrotask(() => {
              restoreExampleAfterCompanionEdit(touched, hadBefore, prevFiles, prevTiming);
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
