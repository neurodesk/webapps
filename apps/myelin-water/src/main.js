import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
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

const BASE_PARAMETERS = [
  "model",
  "echoSpacingMs",
  "regularization",
  "t2MinMs",
  "t2MaxMs",
  "nT2",
  "spMinMs",
  "spMaxMs",
  "mpMinMs",
  "mpMaxMs",
  "sigmoidWidthMs",
];

function computeActiveParameters(params) {
  const isEpg = (params?.model ?? "epg") === "epg";
  const faMode = params?.flipAngleMode ?? "optimize";
  const reg = params?.regularization ?? "chi2";
  const hasMask = !document.getElementById("maskFiles")?.hidden;
  const active = [...BASE_PARAMETERS];
  if (!hasMask) active.push("maskThresholdPct");
  if (reg === "chi2") active.push("chi2Factor");
  if (isEpg) {
    active.push("flipAngleMode", "t1Ms", "refConAngleDeg");
    if (faMode === "optimize") active.push("minRefAngleDeg");
    else if (faMode === "fixed") active.push("fixedFlipAngleDeg");
    else if (faMode === "b1map") active.push("b1Units");
  }
  return active;
}

function inputRequirements(params) {
  const isEpg = (params?.model ?? "epg") === "epg";
  const needsB1 = isEpg && (params?.flipAngleMode ?? "optimize") === "b1map";
  return {
    activeRoles: needsB1 ? ["image", "b1map", "mask"] : ["image", "mask"],
    requiredRoles: needsB1 ? ["image", "b1map"] : ["image"],
    activeParameters: computeActiveParameters(params),
  };
}

function syncVisibleControls() {
  const model = document.getElementById("model").value;
  const faMode = document.getElementById("flipAngleMode").value;
  const reg = document.getElementById("regularization").value;
  const isEpg = model === "epg";
  const needsB1 = isEpg && faMode === "b1map";
  const hasMask = !document.getElementById("maskFiles")?.hidden;

  const setHidden = (id, hidden) => {
    const field = fieldOf(id);
    if (field && field.hidden !== hidden) field.hidden = hidden;
  };

  setHidden("b1mapInput", !needsB1);
  setHidden("flipAngleMode", !isEpg);
  setHidden("t1Ms", !isEpg);
  setHidden("refConAngleDeg", !isEpg);
  setHidden("minRefAngleDeg", !(isEpg && faMode === "optimize"));
  setHidden("fixedFlipAngleDeg", !(isEpg && faMode === "fixed"));
  setHidden("b1Units", !needsB1);
  setHidden("chi2Factor", reg !== "chi2");
  setHidden("maskThresholdPct", hasMask);
}

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
new MutationObserver(syncVisibleControls).observe(document.getElementById("maskFiles"), {
  attributes: true,
  attributeFilter: ["hidden"],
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

// Mark auxiliary B1+ and mask inputs as kind="mask" so whole-page drops only route to the 4D series.
for (const inputId of ["b1mapInput", "maskInput"]) {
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

// Keep matching-grid B1+ and mask companions when an already-loaded 4D series is replaced manually;
// clear mismatched companions with Undo support and a status notice.
const ROLE_LABELS = { image: "multi-echo series", b1map: "B1+ map", mask: "ROI mask" };
const ALL_ROLES = ["image", "b1map", "mask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: ROLE_LABELS[role] ?? role,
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
let pendingByField = new Map();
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
      trackedFiles.set(input, byRole.get(role) ?? []);
    }
  };
}

for (const { input, clearBtn } of ALL_ROLES) {
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      trackedFiles.set(input, []);
      if (!autoClearing) reportInputFiles(input, [], { cancelPending: true });
    });
  }
}

document.getElementById("inputSection").addEventListener("nd-files", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const field = event.target?.closest?.("nd-file-field");
  if (!field) return;

  // Report field-drop and picker files for ALL roles (including the primary 4D series)
  // so pageDrop's Undo snapshot always restores the full scan + B1+ + mask pairing.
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
      const pending = pendingByField;
      touchedFields = new Set();
      loadedBeforeBatch = new Set();
      prevFilesBeforeBatch = new Map();
      pendingByField = new Map();
      batchPending = false;
      const exampleState = document
        .querySelector("[data-neurodesk-examples]")
        ?.getAttribute("data-example-state");
      const primary = ALL_ROLES.find((r) => r.isPrimary);
      const replacedPrimary = Boolean(primary && hadBefore.has(primary.field) && touched.has(primary.field));
      if (exampleState !== "loading" && replacedPrimary) {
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
          })();
        }
      }
      syncVisibleControls();
    });
  }
  touchedFields.add(field);
});

syncVisibleControls();
