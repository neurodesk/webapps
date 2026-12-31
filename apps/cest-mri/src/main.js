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

function computeActiveParameters(params) {
  const mode = params?.analysisMode ?? "asymmetry";
  const b0 = params?.b0Method ?? "smoothing_spline";
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = ["analysisMode", "offsetsPpm", "b0Method", "m0OffsetMinPpm"];
  if (mode === "asymmetry") {
    active.push("targetOffsetPpm", "smoothingParam");
  } else {
    active.push("lorentzianModel");
    if (b0 === "smoothing_spline") active.push("smoothingParam");
  }
  if (b0 === "smoothing_spline" || b0 === "lorentzian_water") {
    active.push("b0SearchRangePpm");
  }
  if (!hasMask) active.push("maskThresholdPct");
  return active;
}

function inputRequirements(params) {
  const b0 = params?.b0Method ?? "smoothing_spline";
  const needExternalB0 = b0 === "external";
  return {
    activeRoles: needExternalB0 ? ["image", "b0map", "mask"] : ["image", "mask"],
    requiredRoles: needExternalB0 ? ["image", "b0map"] : ["image"],
    activeParameters: computeActiveParameters(params),
  };
}

const modeEl = document.getElementById("analysisMode");
const b0MethodEl = document.getElementById("b0Method");

function syncVisibleControls() {
  const mode = modeEl.value;
  const b0 = b0MethodEl.value;
  const hasMask = !document.getElementById("maskFiles")?.hidden;

  const setHidden = (id, hidden) => {
    const field = fieldOf(id);
    if (field && field.hidden !== hidden) field.hidden = hidden;
  };

  setHidden("targetOffsetPpm", mode !== "asymmetry");
  setHidden("lorentzianModel", mode !== "lorentzian");
  setHidden("smoothingParam", mode !== "asymmetry" && b0 !== "smoothing_spline");
  setHidden("b0SearchRangePpm", b0 !== "smoothing_spline" && b0 !== "lorentzian_water");
  setHidden("maskThresholdPct", hasMask);

  const b0Field = document.getElementById("b0mapSlot")?.closest(".nd-field");
  if (b0Field) b0Field.hidden = b0 !== "external";

  const runBtn = document.getElementById("runButton");
  if (runBtn && !runBtn.disabled) {
    const rawOffsets = (document.getElementById("offsetsPpm")?.value ?? "").trim();
    if (!rawOffsets) runBtn.disabled = true;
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
for (const id of ["imageFiles", "b0mapFiles", "maskFiles"]) {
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

// Mark auxiliary B0 map and ROI mask inputs as kind="mask" so whole-page drops only route to the 4D CEST series.
for (const inputId of ["b0mapInput", "maskInput"]) {
  const host = document.getElementById(inputId)?.closest("nd-file-field");
  if (host) host.setAttribute("kind", "mask");
}

// Keep the primary 4D series, B0 map, and ROI mask in one replacement / Clear / Undo transaction:
// - Replacing or clearing the primary series clears stale companions automatically.
// - Slot drops onto the primary field and page drops over examples both offer Undo restoring all roles.
const ALL_ROLES = ["image", "b0map", "mask"].map((role) => {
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
let slotDropPending = false;
let autoClearing = false;

function reportInputFiles(input, files, extra = {}) {
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

// Report loaded example files to pageDrop before nd-example-status="ready" so dropping over
// a loaded example offers Undo restoring the example's image, B0 map, and ROI mask together.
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
    loadedBeforeBatch = new Set(
      ALL_ROLES.filter((r) => r.filesInfo && !r.filesInfo.hidden).map((r) => r.field)
    );
    prevFilesBeforeBatch = new Map(ALL_ROLES.map((r) => [r.input, [...(trackedFiles.get(r.input) ?? [])]]));
    queueMicrotask(() => {
      const touched = touchedFields;
      const hadBefore = loadedBeforeBatch;
      const prevFiles = prevFilesBeforeBatch;
      const wasSlotDrop = slotDropPending;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      slotDropPending = false;
      batchPending = false;

      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));

      if (exampleState !== "loading" && replacedPrimary) {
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
      }
      syncVisibleControls();
    });
  }
  touchedFields.add(field);

  const entry = ALL_ROLES.find((r) => r.field === field);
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
