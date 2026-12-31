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
  const preset = params?.aerationPreset ?? "clinical_gattinoni";
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = ["aerationPreset"];
  if (preset === "custom") {
    active.push("hyperHu", "normUpperHu", "nonAeratedHu");
  }
  if (!hasMask) {
    active.push("autoUpperHu", "autoLowerHu", "fillHoles2d", "minSecondComponentRatio");
  }
  return active;
}

function inputRequirements(params) {
  return {
    activeRoles: ["image", "mask"],
    requiredRoles: ["image"],
    activeParameters: computeActiveParameters(params),
  };
}

const presetEl = document.getElementById("aerationPreset");

function syncVisibleControls() {
  const isCustom = presetEl.value === "custom";
  const hasMask = !document.getElementById("maskFiles")?.hidden;

  const setHidden = (id, hidden) => {
    const field = fieldOf(id);
    if (field && field.hidden !== hidden) field.hidden = hidden;
  };

  setHidden("hyperHu", !isCustom);
  setHidden("normUpperHu", !isCustom);
  setHidden("nonAeratedHu", !isCustom);

  const adv = document.getElementById("advancedSettings");
  if (adv && adv.hidden !== hasMask) adv.hidden = hasMask;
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
new MutationObserver(syncVisibleControls).observe(document.getElementById("statusText"), {
  childList: true,
  characterData: true,
  subtree: true,
});

// Mark optional lung mask as kind="mask" so whole-page drops route to the CT volume.
const maskHost = document.getElementById("maskInput")?.closest("nd-file-field");
if (maskHost) maskHost.setAttribute("kind", "mask");

// Synchronize primary CT volume and optional lung mask across Clear, page drop, slot drop, and Undo.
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
let slotDropPending = false;
let autoClearing = false;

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
