import { createDicomConverter, registerAppAutomation } from '../vendor/webapp-components/src/automation/index.js';
import { anatomicalGrid } from "./orientation.js";
import {
  formatFilenameHtml,
  selectAutoPreviewTarget,
  selectInitialPreviewFile,
} from "./input-preview.js";
import { fileField, technicalLog, setViewerVisible } from "./workspace.js";
import {
  ProgressManager,
  createResultList,
  createExampleSelector,
} from "../vendor/webapp-components/src/ui/index.js";
import { createPacsPanel } from "../vendor/webapp-components/src/elements/pacs-panel.js";
// Easy MP2RAGE T1 Map, in-browser controller.
// Parses NIfTI in JS (nifti.js), runs the WASM core in a Web Worker, previews
// with a self-contained canvas viewer, and offers client-side downloads. Local
// processing keeps images and results in this tab (the hosted page loads GA4,
// which sees page views only and sets cookies).
import { readNifti, voxelGrid, writeNiftiF32, writeNiftiGz } from "../vendor/easy-mp2rage/src/nifti.js";
import { sameVoxelGrid } from "../vendor/webapp-components/src/file-io/NiftiUtils.js";
import {
  B1_MAP_KINDS,
  MP2RAGE_PARAM_LABELS,
  assertNonEmptyT1Map,
  b1VoltageFactor,
  extractSidecarParams,
  filterMatchingSidecars,
  formatSidecarSourceNote,
  normalizeUniForT1,
  outputFiles,
  parametersRecord,
  validateMp2rageParams,
  validateSa2rageParams,
} from "../vendor/easy-mp2rage/src/outputs.js";
import { zipStore } from "./zip.js";
import { bidsPath, indexBids } from "./bids.js";
import initWasm, {
  parse_dicom_series,
  write_dicom_t1,
} from "../vendor/easy-mp2rage/wasm/mp2rage_wasm.js";

let wasmReady;
function ensureWasm() {
  if (!wasmReady)
    wasmReady = initWasm({
      module_or_path: new URL(
        "../vendor/easy-mp2rage/wasm/mp2rage_wasm_bg.wasm",
        import.meta.url
      ),
    }).catch((e) => {
      wasmReady = null; // try again on the next use
      throw e;
    });
  return wasmReady;
}
ensureWasm().catch(() => {}); // load it with the page

const $ = (s) => document.querySelector(s);
const log = (message) => technicalLog.log(message);
const APP_VERSION = "0.9.20261230";
function currentAppVersion() {
  return (
    document.querySelector("script[data-app-version]")?.dataset.appVersion
    || APP_VERSION
  );
}
const progressManager = new ProgressManager({
  barElement: $("#progress"),
  textElement: $("#statusText"),
  elapsedElement: $("#elapsed"),
  cancelElement: $("#stop"),
});
let pacsCancelFn = null;
let activePacsContext = null;
let lastT1Run = null;
let pacsPanel = null;
let exampleSelector;
const results = createResultList({
  element: $("#resultList"),
  onView: (key) => {
    $("#viewSel").value = key;
    showView(key);
  },
  onDownload: (key) =>
    $("#downloads").querySelector(`[data-output="${key}"]`)?.click(),
});

// ---- parameter specs -------------------------------------------------------
const MP_SPEC = [
  ["tr", "TR (s)", 4.3, 5.0, 0.001],
  ["ti1", "TI1 (s)", 0.84, 0.7, 0.001],
  ["ti2", "TI2 (s)", 2.37, 2.5, 0.001],
  ["fa1", "flip 1 (°)", 5, 4, 0.1],
  ["fa2", "flip 2 (°)", 6, 5, 0.1],
  ["nz1", "NZslices 1", 64, 64, 1],
  ["nz2", "NZslices 2", 128, 128, 1],
  ["trflash", "TRFLASH (s)", 0.007, 0.007, 0.0001],
  ["inveff", "inversion eff.", 0.96, 0.96, 0.01],
];
const SA_SPEC = [
  ["tr", "TR (s)", 2.4, 2.4, 0.001],
  ["ti1", "TD1 (s)", 0.15, 0.15, 0.001],
  ["ti2", "TD2 (s)", 1.5, 1.5, 0.001],
  ["fa1", "flip 1 (°)", 6, 6, 0.1],
  ["fa2", "flip 2 (°)", 6, 6, 0.1],
  ["nz1", "NZslices 1", 24, 24, 1],
  ["nz2", "NZslices 2", 24, 24, 1],
  ["trflash", "TRFLASH (s)", 0.005, 0.005, 0.0001],
  ["avgt1", "average T1 (s)", 1.5, 1.2, 0.05],
];
const B1_SPEC = [
  ["type", "map type", "tfl", "tfl"],
  ["refangle", "ref flip (°)", 80, 80, 1],
];

function buildForm(grid, spec, prefix) {
  grid.innerHTML = "";
  for (const [id, label, d7] of spec) {
    const f = document.createElement("div");
    f.className = "nd-field";
    const lab = document.createElement("label");
    lab.textContent = label;
    let inp;
    if (id === "type") {
      inp = document.createElement("select");
      for (const t of ["tfl", "percent", "relative"]) {
        const o = document.createElement("option");
        o.value = o.textContent = t;
        inp.appendChild(o);
      }
      inp.value = d7;
    } else {
      inp = document.createElement("input");
      inp.type = "number";
      inp.value = d7;
      inp.step = spec.find((s) => s[0] === id)[4] ?? "any";
    }
    inp.id = `${prefix}_${id}`;
    lab.htmlFor = inp.id;
    f.appendChild(lab);
    f.appendChild(inp);
    grid.appendChild(f);
  }
}
function applyPreset(which, { preserveUser = false } = {}) {
  if (!preserveUser) {
    state.userParams.clear();
    if ($("#t1slope")) $("#t1slope").value = "0";
  }
  for (const [id, , , d3] of MP_SPEC) {
    if (preserveUser && state.userParams.has(id)) continue;
    const e = $(`#mp_${id}`);
    if (e) e.value = which === "3T" ? d3 : MP_SPEC.find((s) => s[0] === id)[2];
  }
  for (const [id, , , d3] of SA_SPEC) {
    if (preserveUser && state.userParams.has(`sa_${id}`)) continue;
    const e = $(`#sa_${id}`);
    if (e) e.value = which === "3T" ? d3 : SA_SPEC.find((s) => s[0] === id)[2];
  }
  state.presetParams.clear();
  state.assumedParams.clear();
  state.saPresetParams?.clear();
  state.saAssumedParams?.clear();
  state.sidecarParamCount = 0;
  $("#paramSrcNote").textContent = which + " preset";
  $("#paramSource").value = "manual";
  if (typeof renderWarnings === "function") renderWarnings();
  if (typeof invalidatePacsResult === "function") invalidatePacsResult();
}
buildForm($("#mpGrid"), MP_SPEC, "mp");
buildForm($("#saGrid"), SA_SPEC, "sa");
buildForm($("#b1Grid"), B1_SPEC, "b1");
document
  .querySelectorAll(".presetbtn")
  .forEach((b) => (b.onclick = () => {
    applyPreset(b.dataset.preset);
    state.userParams.set("preset", b.dataset.preset);
  }));

const num = (id) => parseFloat($(id).value);
const mpParams = () => [
  num("#mp_tr"),
  num("#mp_ti1"),
  num("#mp_ti2"),
  num("#mp_fa1"),
  num("#mp_fa2"),
  num("#mp_nz1"),
  num("#mp_nz2"),
  num("#mp_trflash"),
  num("#mp_inveff"),
];
const saParams = () => [
  num("#sa_tr"),
  num("#sa_ti1"),
  num("#sa_ti2"),
  num("#sa_fa1"),
  num("#sa_fa2"),
  num("#sa_nz1"),
  num("#sa_nz2"),
  num("#sa_trflash"),
  num("#sa_avgt1"),
];

// ---- file ingest -----------------------------------------------------------
const ROLES = ["(ignore)", "UNI", "INV1", "INV2", "SA2RAGE", "B1 map"];
// userParams: values set by hand. A BIDS session has its own, since its files are read again before a run.
const state = { files: [], jsons: [], presetParams: new Set(), assumedParams: new Set(), saPresetParams: new Set(), saAssumedParams: new Set(), userParams: new Map(), sidecarParamCount: 0 };
let appMode = "single"; // 'single' (drag/drop, DICOM) or 'bids' (whole directory)

function guessRole(name, volumes) {
  const n = name.toLowerCase();
  // one volume with "b1" and no inversion in its name: the scanner's own map from an SA2RAGE
  if (/sa2rage|sa2/.test(n))
    return volumes === 1 && /b1/.test(n) && !/inv/.test(n) ? "(ignore)" : "SA2RAGE";
  // A flip-angle map ("famp") is unambiguously the B1 map, strongest signal.
  if (/famp|flip.?angle|fa[_-]?map/.test(n)) return "B1 map";
  // Structural MP2RAGE images are matched BEFORE the weaker b1map/tfl hint:
  // Siemens MP2RAGE is itself a TFL sequence ("tfl3d1"), so "tfl" can appear in
  // UNI/INV filenames and must not shadow their real role.
  // Match the inversions first, and anchor the UNI hint to a token boundary, so a
  // subject/site label containing the trigram "uni" (e.g. sub-uni01, community01)
  // cannot mislabel an INV image as UNI.
  if (/inv-?2|inv2/.test(n)) return "INV2";
  if (/inv-?1|inv1/.test(n)) return "INV1";
  if (/(?:^|[_.-])uni(?:t1|den)?(?:[_.-]|$)/.test(n)) return "UNI";
  // A Siemens TFL B1-mapping sequence (TB1TFL / tfl_b1map) also exports an
  // anatomical reference, that one must be ignored, not used for correction.
  if (/tb1tfl|b1map|_b1\b|tfl.?b1|b1.?map/.test(n))
    return /anat/.test(n) ? "(ignore)" : "B1 map";
  return "(ignore)";
}

async function readImageRecord(file, buffer) {
  const nii = await readNifti(buffer);
  return {
    name: file.name,
    size: file.size,
    dims: nii.dims,
    affine: nii.affine,
    data: nii.data,
    role: guessRole(file.name, nii.dims[3] || 1),
  };
}

async function addFiles(fileList) {
  if (appMode === "bids") {
    log('In BIDS mode, switch to "Single dataset" to load individual files.');
    return;
  }
  const added = [];
  for (const file of fileList) {
    const lower = file.name.toLowerCase();
    const buf = await file.arrayBuffer();
    if (lower.endsWith(".json")) {
      try {
        const js = JSON.parse(new TextDecoder().decode(buf));
        state.jsons.push({ name: file.name, json: js });
        // an MP2RAGE sidecar is used after a preset too
        if (
          $("#paramSource").value === "manual" &&
          extractSidecarParams([state.jsons.at(-1)]).fromSidecar.length
        )
          $("#paramSource").value = "json";
        if ($("#paramSource").value === "json") applySidecars(state.jsons);
        log(`sidecar: ${file.name}`);
      } catch (e) {
        log(`could not parse ${file.name}: ${e}`);
      }
      continue;
    }
    if (!/\.nii(\.gz)?$/.test(lower)) {
      log(`skipped ${file.name} (not .nii/.nii.gz/.json)`);
      continue;
    }
    try {
      const rec = await readImageRecord(file, buf);
      state.files.push(rec);
      added.push(rec);
      log(`loaded ${file.name}  [${rec.dims.join("×")}]  → ${rec.role}`);
    } catch (e) {
      log(`failed to read ${file.name}: ${e}`);
    }
  }
  if (added.length && state.jsons.length && $("#paramSource").value === "json") {
    resetAndApplySidecars(state.jsons);
  }
  fillB1Angle();
  if (typeof invalidatePacsResult === "function") invalidatePacsResult();
  renderTable();
  refreshRunState();
  autoPreviewAddedInputs(added);
}

function activeMp2rageNames() {
  return ["UNI", "INV1", "INV2"]
    .map((role) => state.files.find((f) => f.role === role)?.name)
    .filter(Boolean);
}

function resetAndApplySidecars(jsons, { preserveUser = true } = {}) {
  const scoped = filterMatchingSidecars(activeMp2rageNames(), jsons);
  const b0 = scoped
    .map((j) => parseFloat(j.json?.MagneticFieldStrength))
    .find((v) => Number.isFinite(v));
  const preset = !b0 && state.userParams.get("preset");
  applyPreset(preset || (b0 >= 6.5 ? "7T" : "3T"), { preserveUser });
  applySidecars(jsons, { preserveUser });
  $("#paramSource").value = "json";
}

function applySidecars(jsons, { preserveUser = true } = {}) {
  if (!preserveUser) state.userParams.clear();
  const scoped = filterMatchingSidecars(activeMp2rageNames(), jsons);
  const { values, fromSidecar, presetKeys, assumedKeys } = extractSidecarParams(scoped);
  for (const [key, value] of Object.entries(values)) {
    if (preserveUser && state.userParams.has(key)) continue;
    const el = $(`#mp_${key}`);
    if (el) el.value = value;
  }
  const sa = state.files.find((f) => f.role === "SA2RAGE");
  if (sa) {
    const saNames = sa.inputNames || [sa.name];
    const saJsons = filterMatchingSidecars(saNames, jsons);
    const saParsed = extractSidecarParams(saJsons, { sa2rage: true });
    for (const [key, value] of Object.entries(saParsed.values)) {
      const el = $(`#sa_${key}`);
      if (el && !state.userParams.has(`sa_${key}`)) el.value = value;
    }
    state.saPresetParams = new Set(
      preserveUser ? saParsed.presetKeys.filter((k) => !state.userParams.has(`sa_${k}`)) : saParsed.presetKeys
    );
    state.saAssumedParams = new Set(
      preserveUser ? saParsed.assumedKeys.filter((k) => !state.userParams.has(`sa_${k}`)) : saParsed.assumedKeys
    );
  } else {
    state.saPresetParams?.clear();
    state.saAssumedParams?.clear();
  }
  const keptPreset = preserveUser ? presetKeys.filter((k) => !state.userParams.has(k)) : presetKeys;
  const keptAssumed = preserveUser ? assumedKeys.filter((k) => !state.userParams.has(k)) : assumedKeys;
  state.presetParams = new Set(keptPreset);
  state.assumedParams = new Set(keptAssumed);
  state.sidecarParamCount = fromSidecar.length;
  $("#paramSrcNote").textContent = formatSidecarSourceNote(keptPreset, fromSidecar.length, keptAssumed);
  if (typeof renderWarnings === "function") renderWarnings();
}

function reloadFromJsons() {
  if (!state.jsons.length) {
    log("no JSON sidecars loaded, drop the .json files too");
    return;
  }
  resetAndApplySidecars(state.jsons, { preserveUser: false });
  $("#paramSource").value = "json";
  log(`reloaded MP2RAGE parameters from ${state.jsons.length} sidecar(s)`);
}
$("#reloadJson").onclick = reloadFromJsons;
$("#paramSource").onchange = () => {
  const v = $("#paramSource").value;
  if (v === "json") reloadFromJsons();
  else {
    state.presetParams.clear();
    state.assumedParams.clear();
    state.saPresetParams?.clear();
    state.saAssumedParams?.clear();
    state.sidecarParamCount = 0;
    $("#paramSrcNote").textContent =
      v === "dicom" ? "from DICOM headers" : "manual";
    renderWarnings();
  }
};
for (const [key] of MP_SPEC) {
  const el = $(`#mp_${key}`);
  if (el) {
    el.addEventListener("change", () => {
      state.userParams.set(key, el.value);
      const removedPreset = state.presetParams.delete(key);
      const removedAssumed = state.assumedParams.delete(key);
      if ((removedPreset || removedAssumed) && $("#paramSource").value === "json") {
        $("#paramSrcNote").textContent = formatSidecarSourceNote(
          [...state.presetParams],
          state.sidecarParamCount,
          [...state.assumedParams],
        );
      }
      renderWarnings();
    });
  }
}
for (const [key] of SA_SPEC) {
  const el = $(`#sa_${key}`);
  if (el) {
    el.addEventListener("change", () => {
      state.userParams.set(`sa_${key}`, el.value);
      state.saPresetParams?.delete(key);
      state.saAssumedParams?.delete(key);
      renderWarnings();
    });
  }
}
$("#b1Grid").addEventListener("change", (e) => {
  state.userParams.set(e.target.id, e.target.value);
  renderWarnings();
});
$("#t1slope")?.addEventListener("change", () => {
  state.userParams.set("t1slope", $("#t1slope").value);
  renderWarnings();
});

function renderTable() {
  const tb = $("#filetable tbody");
  tb.innerHTML = "";
  for (const [i, f] of state.files.entries()) {
    const tr = document.createElement("tr");
    const nameTd = document.createElement("td");
    nameTd.className = "clickname";
    nameTd.title = "click to preview this image in the viewer";
    nameTd.setAttribute("role", "button");
    nameTd.setAttribute("tabindex", "0");
    nameTd.setAttribute("aria-label", "Preview " + f.name);
    nameTd.innerHTML = `👁 <span>${formatFilenameHtml(f.name, esc)}</span><p class="nd-hint">${f.dims.join(" × ")}</p>`;
    nameTd.onclick = () => previewInput(f);
    nameTd.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        previewInput(f);
      }
    };
    tr.appendChild(nameTd);
    const roleTd = document.createElement("td");
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", "Role for " + f.name);
    for (const r of ROLES) {
      const o = document.createElement("option");
      o.value = o.textContent = r;
      if (r === f.role) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => {
      f.role = sel.value;
      if (state.jsons.length && $("#paramSource").value === "json") {
        resetAndApplySidecars(state.jsons);
      } else if ($("#paramSource").value !== "manual") applyDicomParams(f);
      fillB1Angle();
      renderWarnings();
      invalidatePacsResult();
      refreshRunState();
    };
    roleTd.appendChild(sel);
    tr.appendChild(roleTd);
    const del = document.createElement("td");
    const b = document.createElement("button");
    b.className = "nd-btn nd-btn-secondary nd-btn-icon";
    b.textContent = "✕";
    b.setAttribute("aria-label", "Remove " + f.name);
    b.onclick = () => {
      const [removed] = state.files.splice(i, 1);
      if (removed === currentPreviewFile) {
        currentPreviewFile = null;
        delete outputs.__preview;
        if (!isShowingComputedResult()) {
          const fallback = selectInitialPreviewFile(state.files);
          if (fallback) previewInput(fallback, true, { scroll: false });
          else setViewerVisible(false);
        }
      }
      invalidatePacsResult();
      renderTable();
      refreshRunState();
    };
    del.appendChild(b);
    tr.appendChild(del);
    tb.appendChild(tr);
  }
  // JSON sidecar rows
  for (const [i, j] of state.jsons.entries()) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>📄 ${formatFilenameHtml(
      j.name,
      esc
    )}</td><td class="nd-hint">JSON parameters</td>`;
    const del = document.createElement("td");
    const b = document.createElement("button");
    b.className = "nd-btn nd-btn-secondary nd-btn-icon";
    b.textContent = "✕";
    b.setAttribute("aria-label", "Remove " + j.name);
    b.onclick = () => {
      state.jsons.splice(i, 1);
      invalidatePacsResult();
      renderTable();
    };
    del.appendChild(b);
    tr.appendChild(del);
    tb.appendChild(tr);
  }
  $("#filetable").hidden = state.files.length === 0 && state.jsons.length === 0;
  renderWarnings();
}

function byRole(r) {
  return state.files.find((f) => f.role === r);
}

// ---- import sanity checks (ND / duplicates / B1 anat-vs-famp) --------------
const esc = (s) =>
  String(s).replace(
    /[&<>]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])
  );

// DICOM ImageType (0008,0008) tokens for a file, from the DICOM header, or from
// a matching dcm2niix .json sidecar for a NIfTI. Returns an UPPERCASE array or null.
function sidecar(f) {
  const base = f.name.replace(/\.(nii\.gz|nii)$/i, "").toLowerCase();
  return state.jsons.find(
    (x) => x.name.replace(/\.json$/i, "").toLowerCase() === base
  )?.json;
}
function imageTypeTokens(f) {
  if (f.imageType)
    return f.imageType
      .toUpperCase()
      .split("\\")
      .map((s) => s.trim())
      .filter(Boolean);
  const type = sidecar(f)?.ImageType;
  return Array.isArray(type)
    ? type.map((s) => String(s).toUpperCase().trim())
    : null;
}
// The nominal flip angle of a tfl B1 map. A small one in the header is the readout's.
function b1Angle(f) {
  const fa = f.flip || parseFloat(sidecar(f)?.FlipAngle);
  return fa >= 45 ? fa : null;
}
function fillB1Angle() {
  const b1 = byRole("B1 map");
  if (b1 && !state.userParams.has("b1_refangle"))
    $("#b1_refangle").value = b1Angle(b1) || 80;
}
// Takes B1 from the reference voltage of its own scan to the MP2RAGE's. An automation request can give the factor.
function b1Factor() {
  if (state.b1Scale) return { factor: state.b1Scale, text: `B1 is multiplied by ${state.b1Scale}, as given` };
  return b1VoltageFactor(
    ...[byRole("UNI"), byRole("SA2RAGE") || byRole("B1 map")].map(
      (f) => f && (f.volts || parseFloat(sidecar(f)?.TxRefAmp))
    )
  );
}
// Non-distortion-corrected? ImageType has ND and no DIS2D/DIS3D; else name ends _ND.
function isNonDistCorrected(f) {
  const t = imageTypeTokens(f);
  if (t) return t.includes("ND") && !t.some((x) => x.startsWith("DIS"));
  return /_nd(?=[._-]|$)/i.test(f.name.replace(/\.(nii\.gz|nii)$/i, ""));
}

function renderWarnings() {
  const box = $("#warnings");
  if (!box) return;
  const msgs = [];
  const structural = new Set(["UNI", "INV1", "INV2"]);
  // 1) non-distortion-corrected structural inputs
  for (const f of state.files) {
    if (structural.has(f.role) && isNonDistCorrected(f))
      msgs.push(
        `<b>${esc(f.name)}</b> (${f.role}) is _ND: prefer the distortion-corrected series.`
      );
  }
  // 2) more than one image assigned to the same role
  const byrole = {};
  for (const f of state.files)
    if (f.role !== "(ignore)") (byrole[f.role] ||= []).push(f);
  for (const [role, fs] of Object.entries(byrole))
    if (fs.length > 1)
      msgs.push(
        `<b>${fs.length} images are set to ${role}</b>; only one is used.`
      );
  // 3) an image of a B1 scan that its header does not mark as a flip-angle map
  for (const f of state.files) {
    const t = imageTypeTokens(f);
    const unmarked =
      f.b1Scan ||
      (/b1[ _-]?map|tb1tfl|tfl.?b1/i.test(f.name + " " + (f.seriesDesc || "")) &&
        t &&
        !t.includes("FLIP ANGLE MAP") &&
        (t.includes("M") || t.includes("MAGNITUDE")));
    const unused =
      f.role === "(ignore)" && !byRole("B1 map") && !byRole("SA2RAGE");
    if (unmarked && (f.role === "B1 map" || unused))
      msgs.push(
        `<b>${esc(f.name)}</b> is not marked as a FLIP ANGLE MAP: it can be the B1 scan's anatomical image, or the scanner's own map from an SA2RAGE. Use the FLIP ANGLE MAP or the two SA2RAGE images.`
      );
  }
  const b1 = byRole("B1 map");
  if (
    b1 &&
    !byRole("SA2RAGE") &&
    $("#b1_type")?.value === "tfl" &&
    !state.userParams.has("b1_refangle") &&
    !b1Angle(b1)
  )
    msgs.push(
      `<b>${esc(b1.name)}</b> has no nominal flip angle in its header; check the ref flip.`
    );
  const task = $("#taskSel")?.value || "t1";
  // 4) sequence parameters missing from loaded sidecars (left at preset) or assumed
  if (task !== "denoise" && $("#paramSource")?.value === "json" && state.jsons.length) {
    const missingSeq = [...state.presetParams].filter((k) => k !== "inveff");
    if (missingSeq.length) {
      const names = missingSeq.map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(", ");
      msgs.push(`Sidecars did not provide ${esc(names)}; preset values are in use.`);
    }
    if (state.assumedParams.size) {
      const names = [...state.assumedParams].map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(", ");
      msgs.push(`Scalar NumberShots assumed symmetric (${esc(names)}); confirm slice partial Fourier.`);
    }
    if (byRole("SA2RAGE")) {
      if (state.saPresetParams?.size) {
        const names = [...state.saPresetParams].map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(", ");
        msgs.push(`SA2RAGE sidecars did not provide ${esc(names)}; preset values are in use.`);
      }
      if (state.saAssumedParams?.size) {
        const names = [...state.saAssumedParams].map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(", ");
        msgs.push(`SA2RAGE scalar NumberShots assumed symmetric (${esc(names)}); confirm slice partial Fourier.`);
      }
    }
  }
  // 5) invalid timing units or ordering in the parameter panel
  if (task !== "denoise") {
    const mpErr = validateMp2rageParams(mpParams());
    if (mpErr) msgs.push(esc(mpErr));
    if (byRole("SA2RAGE")) {
      const saErr = validateSa2rageParams(saParams());
      if (saErr) msgs.push(esc(saErr));
    }
  }
  box.innerHTML = msgs.map((m) => `<div>⚠ ${m}</div>`).join("");
  box.hidden = !msgs.length;
}

function refreshRunState() {
  const preserveStatus = Boolean(arguments[0]?.preserveStatus);
  const uni = byRole("UNI"),
    inv1 = byRole("INV1"),
    inv2 = byRole("INV2"),
    sa = byRole("SA2RAGE"),
    b1 = byRole("B1 map");
  const task = $("#taskSel").value;
  $("#regField").hidden = task !== "denoise";
  $("#parameterPanel").hidden = task === "denoise";
  if ($("#slopeBlock")) $("#slopeBlock").hidden = task !== "t1";
  const required = task === "denoise"
    ? [["UNI", uni], ["INV1", inv1], ["INV2", inv2]]
    : task === "b1only"
      ? [["UNI", uni], ["INV2", inv2], ["SA2RAGE", sa]]
      : [["UNI", uni], ["SA2RAGE or B1 map", sa || b1]];
  const missing = required.filter(([, file]) => !file).map(([name]) => name).join(", ");
  const ok = !missing;
  let status = "",
    mode = null,
    label = "Compute";
  if (task === "denoise") {
    label = "Denoise UNI";
    status = "Ready: robust-combination denoising (UNI + INV1 + INV2).";
    $("#saBlock").hidden = true;
    $("#b1Block").hidden = true;
  } else if (task === "b1only") {
    mode = "sa2rage";
    label = "Compute B1 map";
    status = "Ready: relative B1 map from SA2RAGE.";
    $("#saBlock").hidden = false;
    $("#b1Block").hidden = true;
  } else {
    mode = sa ? "sa2rage" : b1 ? "b1map" : null;
    label = "Compute T1 map";
    $("#saBlock").hidden = mode !== "sa2rage";
    $("#b1Block").hidden = mode !== "b1map";
    status = `Ready: ${mode === "sa2rage" ? "SA2RAGE" : "B1-map"} correction${
          inv2 ? "" : " (no INV2 → mask from UNI)"
        }.`;
    if (ok && sa && b1)
      status = `Ready: SA2RAGE correction${
        inv2 ? "" : " (mask from UNI)"
      }. Ignore SA2RAGE to use the B1 map.`;
  }
  const hasInputs = state.files.length > 0;
  if (missing) status = hasInputs ? `Load or assign ${missing} to continue.` : "Drag and drop files";
  const pacsBusy = Boolean(typeof pacsPanel !== "undefined" && pacsPanel?.busy);
  const loadingBids = Boolean(typeof bidsLoading !== "undefined" && bidsLoading);
  $("#run").disabled = running || loadingBids || pacsBusy || !ok;
  $("#run").textContent = missing && hasInputs ? `Missing: ${missing}` : label;
  if (!running && !pacsBusy && !preserveStatus) $("#statusText").textContent = status;
  return { uni, inv1, inv2, sa, b1, mode, task };
}
$("#taskSel").onchange = refreshRunState;

// ---- DICOM folders --------------------------------------------------------
// Only the UNI's own header counts: an SA2RAGE has two inversion times as well.
function applyDicomParams(f, note = "from DICOM header") {
  if (f !== byRole("UNI") || f.params?.length !== 7) return;
  MP_SPEC.slice(0, 7).forEach(([key], i) => {
    $(`#mp_${key}`).value = +f.params[i].toFixed(4);
  });
  $("#paramSrcNote").textContent = note;
  $("#paramSource").value = "dicom";
  log("  auto-filled MP2RAGE parameters from the DICOM ASCCONV header");
}

async function addDicomFolder(name, files, { pair = true } = {}) {
  if (appMode === "bids") {
    log('In BIDS mode, switch to "Single dataset" to load a DICOM folder.');
    return;
  }
  if (!files.length) return;
  log(`reading DICOM folder "${name}" (${files.length} files) …`);
  await ensureWasm();
  const bufs = await Promise.all(files.map((f) => f.arrayBuffer()));
  const total = bufs.reduce((a, b) => a + b.byteLength, 0);
  const concat = new Uint8Array(total),
    offsets = new Uint32Array(bufs.length + 1);
  let o = 0;
  bufs.forEach((b, i) => {
    offsets[i] = o;
    concat.set(new Uint8Array(b), o);
    o += b.byteLength;
  });
  offsets[bufs.length] = o;
  let v,
    src = { concat, offsets };
  try {
    v = parse_dicom_series(concat, offsets);
  } catch (e) {
    log(`  ${name}: ${e}`);
    return;
  }
  // the two SA2RAGE images can be two series, each in a folder of its own
  let inputNames = null;
  const isHalf = (role, d, other) =>
    role === "SA2RAGE" && d[3] === 1 && other !== name;
  const halves = pair && isHalf(v.role, v.dims)
    ? state.files.filter((f) => f.src && isHalf(f.role, f.dims, f.name))
    : [];
  if (halves.length > 1) {
    log(`  ⚠ ${name}: multiple single-volume SA2RAGE folders are already loaded; keeping "${name}" unpaired.`);
  } else if (halves.length === 1) {
    const half = halves[0];
    const n = half.src.concat.length;
    const both = new Uint8Array(n + total);
    both.set(half.src.concat);
    both.set(concat, n);
    const ends = Array.from(offsets).slice(1).map((end) => end + n);
    const combinedSrc = { concat: both, offsets: Uint32Array.from([...half.src.offsets, ...ends]) };
    try {
      v = parse_dicom_series(combinedSrc.concat, combinedSrc.offsets);
      src = combinedSrc;
      state.files.splice(state.files.indexOf(half), 1);
      inputNames = [half.name, name];
      name = `${half.name} + ${name}`;
    } catch (e) {
      log(`  ${half.name} and ${name} are not the two images of one SA2RAGE: ${e}`);
      return;
    }
  }
  if (v.skipped) log(`  ⚠ ${name}: ${v.skipped}`);
  const dims = Array.from(v.dims);
  const b1Scan = v.role === "B1 map?";
  const rec = {
    name,
    inputNames,
    dims,
    affine: v.affine,
    data: v.data,
    role: b1Scan ? "(ignore)" : v.role,
    b1Scan,
    flip: v.flip_angle,
    volts: v.ref_voltage,
    dicom: true,
    imageType: v.image_type,
    seriesDesc: v.series_desc,
    params: Array.from(v.params),
    src,
  };
  state.files.push(rec);
  if (typeof invalidatePacsResult === "function") invalidatePacsResult();
  log(
    `  ${name} → [${dims.join("×")}] role ${rec.role}${
      v.image_type ? "  [" + v.image_type + "]" : ""
    }${b1Scan ? ", a B1 scan's image that is not marked as a flip-angle map" : ""}`
  );
  applyDicomParams(rec);
  fillB1Angle();
  if (typeof invalidatePacsResult === "function") invalidatePacsResult();
  renderTable();
  refreshRunState();
  autoPreviewAddedInputs([rec]);
}

fileField.onFiles(async (files) => {
  exampleSelector?.cancel();
  await addPickedFolders(await files);
});

function pairLoadedSa2rageHalves() {
  const halves = state.files.filter((f) => f.src && f.role === "SA2RAGE" && f.dims[3] === 1);
  if (halves.length > 2) {
    log(`  ⚠ ${halves.length} single-volume SA2RAGE folders were loaded; not pairing automatically. Select only the two delays of one SA2RAGE.`);
    return;
  }
  if (halves.length !== 2 || halves[0].name === halves[1].name) return;
  const [first, second] = halves;
  const n = first.src.concat.length;
  const both = new Uint8Array(n + second.src.concat.length);
  both.set(first.src.concat);
  both.set(second.src.concat, n);
  const ends = Array.from(second.src.offsets).slice(1).map((end) => end + n);
  const combinedSrc = { concat: both, offsets: Uint32Array.from([...first.src.offsets, ...ends]) };
  let v;
  try {
    v = parse_dicom_series(combinedSrc.concat, combinedSrc.offsets);
  } catch (e) {
    log(`  ${first.name} and ${second.name} are not the two images of one SA2RAGE: ${e}`);
    return;
  }
  const idx = state.files.indexOf(first);
  state.files.splice(state.files.indexOf(second), 1);
  state.files.splice(idx, 1, {
    name: `${first.name} + ${second.name}`,
    inputNames: [first.name, second.name],
    dims: Array.from(v.dims),
    affine: v.affine,
    data: v.data,
    role: v.role,
    b1Scan: false,
    flip: v.flip_angle,
    volts: v.ref_voltage,
    dicom: true,
    imageType: v.image_type,
    seriesDesc: v.series_desc,
    params: Array.from(v.params),
    src: combinedSrc,
  });
  log(`  paired ${first.name} + ${second.name} → [${Array.from(v.dims).join("×")}] role ${v.role}`);
  renderTable();
  refreshRunState();
}

// folder picker (reliable DICOM import): groups the selected files by their
// containing directory, so picking one series folder OR a parent of several works.
// Evaluates the entire batch before pairing two single-volume SA2RAGE folders.
async function addPickedFolders(fileList) {
  if (running) {
    log("Stop processing before changing inputs.");
    return;
  }
  const groups = {};
  for (const f of [...fileList]) {
    const rel = f.webkitRelativePath || f._webkitRelativePath || f.name;
    const dir = rel.includes("/")
      ? rel.slice(0, rel.lastIndexOf("/"))
      : "(folder)";
    (groups[dir] ||= []).push(f);
  }
  let addedDicom = false;
  for (const [dir, fs] of Object.entries(groups)) {
    const niftis = fs.filter((f) => /\.(nii(\.gz)?|json)$/i.test(f.name));
    const dcm = fs.filter((f) => !/\.(nii(\.gz)?|json)$/i.test(f.name));
    if (niftis.length) await addFiles(niftis);
    if (dcm.length) {
      await addDicomFolder(dir.split("/").pop() || dir, dcm, { pair: false });
      addedDicom = true;
    }
  }
  if (addedDicom) pairLoadedSa2rageHalves();
}
// No change event comes when the same files are picked again, so empty the pickers first.
for (const picker of [$("#folder"), $("#bidsInput")])
  picker.onclick = () => {
    picker.value = "";
  };
$("#folder").onchange = (e) => {
  exampleSelector?.cancel();
  void addPickedFolders(e.target.files);
};

// ---- run -------------------------------------------------------------------
let worker = null;
let running = false;
let pendingRun;
let automationProgress;
let derivedFiles = [];

function settleRun(error) {
  const pending = pendingRun;
  pendingRun = null;
  if (error) pending?.reject(error);
  else pending?.resolve(derivedFiles);
}

// A fresh worker per run gives a clean WASM linear-memory heap, the large f64
// intermediates from a previous run are freed with the old instance. This is the
// "clear cache" that stops re-runs from exhausting memory and crashing.
function freshWorker() {
  if (worker) {
    try {
      worker.terminate();
    } catch (e) {
      /* ignore */
    }
  }
  worker = new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
  });
  worker.onerror = (e) => {
    log("✖ worker error: " + (e.message || e));
    stopProcessing(undefined, new Error(e.message || "Worker failed"));
  };
  return worker;
}

const outputs = {}; // key -> {data, dims, affine, label, range, cmap}
let curKey = "t1";
let lastViews = null; // result view list, so input previews can offer a way back
let currentPreviewFile = null;
function isShowingComputedResult() {
  return (
    !$("#viewerWrap").hidden
    && curKey !== "__preview"
    && Boolean(outputs[curKey])
  );
}
function autoPreviewAddedInputs(addedFiles, { includeResultViews = true } = {}) {
  const target = selectAutoPreviewTarget({
    addedFiles,
    allFiles: state.files,
    currentPreviewFile,
    showingComputedResult: isShowingComputedResult(),
  });
  if (target) previewInput(target, includeResultViews, { scroll: false });
}
function clearOutputs() {
  derivedFiles = [];
  lastT1Run = null;
  lastViews = null;
  currentPreviewFile = null;
  for (const k of Object.keys(outputs)) delete outputs[k];
  results.render();
  $("#outputSection").open = false;
  refreshPacsSendButton();
}
let objectUrls = []; // download blob: URLs, revoked before each rebuild to avoid leaks
function revokeDownloadUrls() {
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
  objectUrls = [];
}

// Reset the run UI (after a result, an error, or Stop).
function finishRun(statusMessage = null, { success = true } = {}) {
  running = false;
  $("#taskSel").disabled = false;
  if (pacsPanel) pacsPanel.disabled = false;
  progressManager.end(statusMessage ?? $("#statusText").textContent, { success });
  refreshRunState(); // restores the correct Run label / enabled state
  if (statusMessage != null) $("#statusText").textContent = statusMessage;
  refreshPacsSendButton();
}

// Stop the current run: terminate the worker (aborts in-flight WASM), keep inputs.
function stopProcessing(msg, error = new DOMException("Processing cancelled", "AbortError")) {
  settleRun(error);
  if (worker) {
    try {
      worker.terminate();
    } catch (e) {
      /* ignore */
    }
    worker = null;
  }
  finishRun(null, { success: false });
  // don't leave a BIDS row stuck on "processing…" if the run was stopped
  if (bidsMode && bidsCurrent && bidsCurrent._state === "running") {
    bidsCurrent._state = "loaded";
    updateBidsStatus(bidsCurrent);
    updateBidsActions(bidsCurrent);
  }
  $("#progress").hidden = true;
  setProgress(0);
  if (msg) log(msg);
}
$("#stop").onclick = () => {
  if (pacsCancelFn) {
    const cancel = pacsCancelFn;
    void Promise.resolve(cancel()).catch(() => {});
    return;
  }
  stopProcessing("■ stopped, inputs and parameters kept. Ready to run again.");
};

// Full reset: clear all inputs, parameters, results and logs back to defaults.
function resetAll() {
  if (
    pacsPanel?.hasUnresolvedDelivery &&
    !confirm(
      "A PACS delivery is in progress or unresolved. Resetting stops monitoring and clears this session while the gateway may still be writing to PACS. Reset anyway?"
    )
  )
    return;
  if (
    (state.files.length || state.jsons.length) &&
    !confirm(
      "Reset everything? This clears all loaded images, JSON sidecars, parameters and results."
    )
  )
    return;
  stopProcessing();
  if (bidsMode) closeBids();
  appMode = "single";
  applyModeVisibility(); // back to the default input mode
  state.files = [];
  state.jsons = [];
  activePacsContext = null;
  pacsPanel?.clearSessionState();
  exampleSelector?.cancel();
  results.render();
  $("#outputSection").open = false;
  clearOutputs();
  lastViews = null;
  curKey = "t1";
  renderTable();
  setViewerVisible(false);
  revokeDownloadUrls();
  $("#downloads").innerHTML = "";
  const wb = $("#warnings");
  if (wb) {
    wb.innerHTML = "";
    wb.hidden = true;
  }
  technicalLog.console.clear();
  applyPreset("7T");
  buildForm($("#b1Grid"), B1_SPEC, "b1");
  $("#paramSource").value = "manual";
  $("#paramSrcNote").textContent = "manual";
  $("#taskSel").value = "t1";
  $("#t1slope").value = 0;
  if ($("#extendFov")) $("#extendFov").checked = false;
  if ($("#deid")) $("#deid").checked = true;
  if ($("#verbose")) $("#verbose").checked = false;
  refreshRunState();
  log("↺ reset, all inputs, parameters and results cleared.");
}
$("#resetAll").onclick = resetAll;

// mismatched grids or a non-2-volume SA2RAGE fail with a clear message instead of
// a silent all-NaN result or a raw WASM panic.
function validateBeforeRun(sel) {
  const { uni, inv1, inv2, sa, b1, mode, task } = sel;
  const d3 = (f) => f.dims.slice(0, 3).join("×");
  const sameGrid = (a, b) => sameVoxelGrid(voxelGrid(a), voxelGrid(b));
  for (const [nm, f] of [
    ["INV2", inv2],
    ["INV1", task === "denoise" ? inv1 : null],
  ]) {
    if (f && !sameGrid(uni, f))
      return `${nm} (${d3(f)}) and UNI (${d3(
        uni
      )}) are not on the same voxel grid. Dimensions, voxel size, orientation and origin must all match.`;
  }
  if (mode === "sa2rage" && sa && (sa.dims[3] || 1) < 2)
    return `An SA2RAGE has two images, and ${sa.name} holds one. Load both DICOM series, or one 2-volume file.`;
  if (mode === "b1map" && b1.dims[3] > 1)
    return `The B1 map has ${b1.dims[3]} volumes. A B1 map has one; a 2-volume SA2RAGE needs the role SA2RAGE (in a BIDS dataset, a name ending in _TB1SRGE).`;
  const bad = [];
  const chk = (names, vals) =>
    names.forEach((n, i) => {
      if (!Number.isFinite(vals[i])) bad.push(n);
    });
  if (task !== "denoise")
    chk(
      ["TR", "TI1", "TI2", "FA1", "FA2", "NZ1", "NZ2", "TRFLASH", "invEff"],
      mpParams()
    );
  if (task === "t1")
    chk(["T1 slope on B1"], [num("#t1slope")]);
  if (mode === "sa2rage")
    chk(
      [
        "SA-TR",
        "SA-TD1",
        "SA-TD2",
        "SA-FA1",
        "SA-FA2",
        "SA-NZ1",
        "SA-NZ2",
        "SA-TRFLASH",
        "avgT1",
      ],
      saParams()
    );
  if (mode === "b1map" && !Number.isFinite(num("#b1_refangle")))
    bad.push("ref flip");
  if (task === "denoise" && !Number.isFinite(num("#reg")))
    bad.push("denoise strength");
  if (bad.length)
    return `These parameter fields are empty or not a number: ${bad.join(
      ", "
    )}. Fill them in (or use a preset).`;
  if (task !== "denoise") {
    const mpErr = validateMp2rageParams(mpParams());
    if (mpErr) return mpErr;
    try {
      normalizeUniForT1(uni.data);
    } catch (e) {
      return e.message;
    }
  }
  if (mode === "sa2rage") {
    const saErr = validateSa2rageParams(saParams());
    if (saErr) return saErr;
  }
  return null;
}

async function runSelectedTask() {
  const sel = refreshRunState();
  const { uni, inv1, inv2, sa, b1, mode, task } = sel;
  if ($("#run").disabled || !uni || running || pacsPanel?.busy) throw new Error("The selected task is not ready to run.");
  const err = validateBeforeRun(sel);
  if (err) {
    $("#statusText").textContent = err;
    $("#parameterPanel").open = true;
    technicalLog.open();
    log("✖ " + err);
    throw new Error(err);
  }
  const completion = new Promise((resolve, reject) => { pendingRun = { resolve, reject }; });
  running = true;
  if (bidsMode && bidsCurrent) {
    bidsCurrent._state = "running";
    updateBidsStatus(bidsCurrent);
    updateBidsActions(bidsCurrent);
  }
  pacsCancelFn = null;
  if (pacsPanel) pacsPanel.disabled = true;
  $("#taskSel").disabled = true;
  $("#run").disabled = true;
  clearOutputs();
  $("#downloads").innerHTML = "";
  setViewerVisible(false);
  $("#progress").hidden = false;
  progressManager.begin("Processing…", { cancellable: true });
  setProgress(5);
  const t0 = performance.now();
  const dims = uni.dims.slice(0, 3);
  // Read once, so the run and its parameters.json record the same values.
  const settings = {
    mp2rage: mpParams(),
    sa2rage: saParams(),
    b1MapType: $("#b1_type").value,
    referenceAngle: num("#b1_refangle"),
    b1Scale: b1Factor().factor,
    t1B1Slope: task === "t1" ? num("#t1slope") : 0,
    deidentifyDicom: $("#deid") ? $("#deid").checked : true,
    extendFov: $("#extendFov") ? $("#extendFov").checked : true,
    fallbackUncorrected: $("#fallbackUncorr") ? $("#fallbackUncorr").checked : false,
    maskSource: inv2 ? "INV2" : "UNI",
    regularization: num("#reg"),
  };
  if ($("#verbose")?.checked) {
    const roles = state.files
      .filter((f) => f.role !== "(ignore)")
      .map((f) => `${f.role}=${f.name}`)
      .join(", ");
    log(
      `  [verbose] task=${task}  mode=${mode || "-"}  grid=${dims.join("×")}`
    );
    log(`  [verbose] roles: ${roles || "(none)"}`);
    log(
      `  [verbose] MP2RAGE [TR,TI1,TI2,FA1,FA2,NZ1,NZ2,TRFLASH,invEff] = ${mpParams()
        .map((x) => +x.toFixed(4))
        .join(", ")}`
    );
    if (mode === "sa2rage")
      log(
        `  [verbose] SA2RAGE [TR,TD1,TD2,FA1,FA2,NZ1,NZ2,TRFLASH,avgT1] = ${saParams()
          .map((x) => +x.toFixed(4))
          .join(", ")}`
      );
    if (mode === "b1map")
      log(
        `  [verbose] B1 map: kind=${$("#b1_type").value} refAngle=${num(
          "#b1_refangle"
        )}° extend-FOV=${$("#extendFov")?.checked}`
      );
    if (task === "denoise")
      log(`  [verbose] denoise β multiplier = ${num("#reg")}`);
  }
  const usedInputs = task === "denoise"
    ? [uni, inv1, inv2].filter(Boolean)
    : [uni, inv2, mode === "sa2rage" ? sa : b1].filter(Boolean);
  const deidDicom = task === "t1" && Boolean(uni?.src) && settings.deidentifyDicom;
  settings.inputs = Object.fromEntries(
    usedInputs.map((f) => [
      f.role,
      deidDicom && f.dicom ? `DICOM ${f.role}` : f.inputNames || f.name,
    ])
  );
  const w = freshWorker();
  w.onmessage = (e) => {
    onResult(e.data, uni, task, mode, t0, settings, usedInputs).catch(error => stopProcessing(undefined, error));
  };
  // Copy every array we post. postMessage transfers *detach* the source buffer,
  // which would empty state.files and crash the next run. Copies keep the loaded
  // inputs pristine and re-runnable.
  let uniCopy;
  let uniRange = [0, 4095];
  if (task === "denoise") {
    uniCopy = uni.data.slice();
    if (uniCopy.some((v) => v < -2200)) uniRange = [-4096, 4094];
  } else {
    const normalized = normalizeUniForT1(uni.data);
    uniCopy = normalized.data === uni.data ? uni.data.slice() : normalized.data;
    if (normalized.scaledFromHalf) {
      uniRange = [-0.5, 0.5];
      log("  normalised float UNI (-0.5..0.5) to 0..4095 for B1-corrected T1 mapping");
    } else if (normalized.scaledFromUnit) {
      uniRange = [0, 1];
      log("  normalised float UNI (0..1) to 0..4095 for B1-corrected T1 mapping");
    } else if (normalized.rangeKind === "-4096..4094") {
      uniRange = [-4096, 4094];
      log("  normalised UNI (-4096..4094) to 0..4095 for B1-corrected T1 mapping");
    }
    if (normalized.clampedCount > 0) {
      log(`  clamped ${normalized.clampedCount} UNI overshoot voxel(s) to supported range`);
    }
  }
  outputs.uni = {
    data: uni.data.slice(),
    dims,
    affine: uni.affine,
    label: "UNI (input)",
    range: uniRange,
    cmap: "gray",
  };

  if (task === "denoise") {
    log("\n▶ denoise (robust combination) …");
    const inv1Copy = inv1.data.slice(),
      inv2Copy = inv2.data.slice();
    const msg = {
      mode: "denoise",
      uni: uniCopy,
      inv1: inv1Copy,
      inv2: inv2Copy,
      dims: Uint32Array.from(dims),
      reg: settings.regularization,
    };
    setProgress(15);
    try {
      w.postMessage(msg, [uniCopy.buffer, inv1Copy.buffer, inv2Copy.buffer]);
    } catch (err) {
      log("worker post failed: " + err);
      stopProcessing(undefined, err);
    }
    return completion;
  }

  log(`\n▶ ${task === "b1only" ? "SA2RAGE → B1 map" : mode + " correction"} …`);
  log(`  ${b1Factor().text}`);
  if (task === "t1" && settings.t1B1Slope)
    log(`  T1's slope on B1: ${settings.t1B1Slope} ms per 0.1 of B1 is taken out`);
  const inv2Copy = inv2 ? inv2.data.slice() : new Float32Array();
  const msg = {
    mode,
    uni: uniCopy,
    inv2: inv2Copy,
    dims: Uint32Array.from(dims),
    uniAff: uni.affine,
    mp: Float64Array.from([...settings.mp2rage, settings.t1B1Slope, settings.b1Scale]),
  };
  msg.fallback = settings.fallbackUncorrected;
  const transfer = [uniCopy.buffer, inv2Copy.buffer];
  if (mode === "sa2rage") {
    const saCopy = sa.data.slice();
    msg.sa = saCopy;
    msg.saDims = Uint32Array.from(sa.dims.slice(0, 3));
    msg.saAff = sa.affine;
    msg.saP = Float64Array.from(settings.sa2rage);
    transfer.push(saCopy.buffer);
  } else {
    const b1Copy = b1.data.slice();
    msg.b1 = b1Copy;
    msg.b1Dims = Uint32Array.from(b1.dims.slice(0, 3));
    msg.b1Aff = b1.affine;
    msg.kind = B1_MAP_KINDS[settings.b1MapType];
    msg.refAngle = settings.referenceAngle;
    msg.extendFov = settings.extendFov;
    transfer.push(b1Copy.buffer);
  }
  setProgress(15);
  try {
    w.postMessage(msg, transfer);
  } catch (err) {
    log("worker post failed: " + err);
    stopProcessing(undefined, err);
  }
  return completion;
}
$("#run").onclick = () => { void runSelectedTask().catch(error => log(error.message)); };

function setProgress(p) {
  automationProgress?.({ value: p / 100, message: $("#statusText").textContent });
  progressManager.setProgress(p / 100);
}

function setupViews(list) {
  const sel = $("#viewSel");
  sel.innerHTML = "";
  for (const [val, label] of list) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = list[0][0];
}

async function onResult(res, uni, task, mode, t0, settings, usedInputs = [uni]) {
  if (!running) return; // stale message from a stopped/replaced worker
  const run = pendingRun; // Stop and the next run replace it
  if (res.type === "log") {
    if ($("#verbose")?.checked) log("  · " + res.message);
    return;
  }
  if (res.type === "error") {
    const full = String(res.message || "unknown error");
    log("✖ processing failed: " + full.split("\n")[0]);
    if (full.includes("\n")) {
      if ($("#verbose")?.checked) log(full);
      else log("  (turn on Verbose log for the full error)");
    }
    if (bidsMode && bidsCurrent) {
      bidsCurrent._state = "error";
      updateBidsStatus(bidsCurrent);
      updateBidsActions(bidsCurrent);
    }
    $("#progress").hidden = true;
    setProgress(0);
    finishRun("Processing failed: " + full.split("\n")[0], { success: false });
    technicalLog.open();
    settleRun(new Error(full));
    return;
  }
  if (res.type === "progress") {
    $("#statusText").textContent = res.stage || "Processing…";
    setProgress(res.pct);
    if (res.stage && $("#verbose")?.checked) log("  · " + res.stage);
    return;
  }
  if (res.type !== "result") return;
  if (task === "t1") {
    try {
      assertNonEmptyT1Map(res.t1);
    } catch (emptyErr) {
      const msg = emptyErr?.message || "Computed T1 map contains no positive voxels.";
      log("✖ processing failed: " + msg);
      if (bidsMode && bidsCurrent) {
        bidsCurrent._state = "error";
        updateBidsStatus(bidsCurrent);
        updateBidsActions(bidsCurrent);
      }
      $("#progress").hidden = true;
      setProgress(0);
      finishRun("Processing failed: " + msg, { success: false });
      technicalLog.open();
      settleRun(emptyErr);
      return;
    }
  }
  setProgress(80);
  const dims = uni.dims.slice(0, 3),
    aff = uni.affine;
  for (const k of ["t1", "t1u", "b1", "unic"]) delete outputs[k];
  let views;
  if (task === "denoise") {
    outputs.unic = {
      data: res.denoised,
      dims,
      affine: aff,
      label: "UNI-DEN (denoised)",
      range: [0, 4095],
      cmap: "gray",
    };
    views = [
      ["unic", "UNI-DEN (denoised)"],
      ["uni", "UNI (input)"],
    ];
  } else {
    outputs.t1 = {
      data: res.t1,
      dims,
      affine: aff,
      label: "T1 corrected (ms)",
      range: [500, 2600],
      cmap: "viridis",
    };
    outputs.t1u = {
      data: res.t1_uncorr,
      dims,
      affine: aff,
      label: "T1 uncorrected (ms)",
      range: [500, 2600],
      cmap: "viridis",
    };
    outputs.b1 = {
      data: res.b1,
      dims,
      affine: aff,
      label: "B1 (relative)",
      range: [0.5, 1.3],
      cmap: "plasma",
    };
    outputs.unic = {
      data: res.uni_corr,
      dims,
      affine: aff,
      label: "UNI corrected",
      range: [0, 4095],
      cmap: "gray",
    };
    views =
      task === "b1only"
        ? [
            ["b1", "B1 (relative)"],
            ["uni", "UNI (input)"],
          ]
        : [
            ["t1", "T1 corrected (ms)"],
            ["t1u", "T1 uncorrected (ms)"],
            ["b1", "B1 (relative)"],
            ["uni", "UNI (input)"],
          ];
  }
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  log(`✔ done in ${secs}s (wasm ${res.ms?.toFixed(0)} ms)`);
  if (res.signVoxels)
    log(`  SA2RAGE: the first image got its sign back in ${res.signVoxels} voxels, where B1 is above about 1.1`);
  if (task === "t1" && mode === "b1map") {
    const inside = res.t1_uncorr.reduce((n, v) => n + (v > 0), 0);
    const bare = res.t1_uncorr.reduce((n, v, i) => n + (v > 0 && !(res.b1[i] > 0)), 0);
    if (bare)
      log(
        `  ⚠ The B1 map does not cover ${bare} of ${inside} voxels (${Math.round(
          (100 * bare) / inside
        )} %), so they get no corrected T1. Extending the B1 map gives them an estimate.`
      );
  }
  if ($("#verbose")?.checked) {
    for (const [k, o] of Object.entries(outputs)) {
      if (k === "uni" || k === "__preview") continue;
      const s = volStats(o.data);
      log(
        `  [verbose] ${o.label}: ${
          s.nz
        } non-zero voxels, median ${s.med.toFixed(
          k === "b1" ? 3 : 0
        )}, range [${s.min.toFixed(0)}, ${s.max.toFixed(0)}]`
      );
    }
  }
  setProgress(100);
  lastViews = views;
  setupViews(views);
  await buildDownloads(task, mode, uni, settings, usedInputs);
  if (run !== pendingRun) return;
  resetPlanes(dims, aff); // axial ~2/3 up, coronal/sagittal mid
  setViewerVisible(true);
  showView($("#viewSel").value);
  b1SanityWarn(task);
  if (bidsMode && bidsCurrent) await bidsRunComplete(task);
  if (run !== pendingRun) return;
  finishRun("Complete. Inspect or download results in Output.", { success: true });
  settleRun();
  setTimeout(() => {
    if (!running && !pacsPanel?.busy) {
      $("#progress").hidden = true;
      setProgress(0);
    }
  }, 800);
}

// ---- downloads -------------------------------------------------------------
async function buildDownloads(task, mode, uni, settings, usedInputs = [uni]) {
  const run = pendingRun;
  const dd = $("#downloads");
  derivedFiles = [];
  revokeDownloadUrls();
  dd.innerHTML = "";
  const items = outputFiles(task, mode);
  results.render(
    Object.fromEntries(
      items
        .filter(([key]) => outputs[key])
        .map(([key]) => [key, { description: outputs[key].label }])
    )
  );
  $("#outputSection").open = true;
  const bundle = []; // {name, data:Uint8Array} for the "download all" zip
  const primaryKey = items[0] ? items[0][0] : null; // t1 / b1 / unic: the session's saved output
  for (const [key, fname] of items) {
    const o = outputs[key];
    if (!o) continue;
    const gz = await writeNiftiGz(o.data, o.dims, o.affine);
    if (run !== pendingRun) return;
    derivedFiles.push({ role: key, file: new File([gz], fname, { type: "application/gzip" }) });
    const link = addLink(
      dd,
      new Blob([gz], { type: "application/gzip" }),
      fname,
      key === primaryKey
    );
    link.dataset.output = key;
    link.hidden = true;
    bundle.push({ name: fname, data: gz });
  }
  // derived DICOM T1 series, only for the T1 task when the UNI input was a DICOM folder
  if (task === "t1" && uni && uni.src && outputs.t1) {
    try {
      await ensureWasm();
      if (run !== pendingRun) return;
      const dims = Uint32Array.from(uni.dims.slice(0, 3));
      // Full millisecond timestamp plus a random suffix: the old low-9-digits salt
      // wrapped every ~11.5 days, so two exports that far apart could reuse UIDs.
      // Date.now() starts with a nonzero digit, so the UID component has no leading zero.
      const salt =
        String(Date.now()) +
        String(Math.floor(Math.random() * 1e6)).padStart(6, "0");
      const deid = settings.deidentifyDicom ?? true;
      const dout = write_dicom_t1(
        uni.src.concat,
        uni.src.offsets,
        outputs.t1.data,
        dims,
        salt,
        deid
      );
      log(
        deid
          ? "  DICOM: output will be de-identified (patient tags removed). A T1 map of the head can still show the face."
          : "  DICOM: output keeps source patient tags (de-identify unchecked)"
      );
      const data = dout.data,
        offs = dout.offsets,
        files = [];
      for (let i = 0; i < offs.length - 1; i++)
        files.push({
          name: `T1map_${String(i + 1).padStart(4, "0")}.dcm`,
          data: data.subarray(offs[i], offs[i + 1]),
        });
      addLink(
        dd,
        new Blob([zipStore(files)], { type: "application/zip" }),
        "T1map_DICOM.zip",
        true
      );
      for (const f of files)
        bundle.push({ name: `T1map_DICOM/${f.name}`, data: f.data });
      log(`  DICOM: derived ${files.length}-slice T1 series ready (.zip)`);
    } catch (e) {
      log("DICOM export skipped: " + e);
    }
  }
  const prov = parametersRecord({
    software: "easy-mp2rage-t1map (wasm)",
    note: "Computed entirely in-browser; no data uploaded.",
    task,
    mode,
    ...settings,
  });
  const provBytes = new TextEncoder().encode(JSON.stringify(prov, null, 2));
  derivedFiles.push({ role: "parameters", file: new File([provBytes], "parameters.json", { type: "application/json" }) });
  addLink(
    dd,
    new Blob([provBytes], { type: "application/json" }),
    "parameters.json"
  );
  bundle.push({ name: "parameters.json", data: provBytes });
  // "download all", one zip of every derivative, shown first and highlighted
  if (bundle.length > 1) {
    const a = addLink(
      dd,
      new Blob([zipStore(bundle)], { type: "application/zip" }),
      "all_derivatives.zip",
      true
    );
    a.textContent = "⬇ Download all (.zip)";

    dd.insertBefore(a, dd.firstChild);
  }
  const ctx = uni?.pacsSourceContext || null;
  const allFromSamePacsContext = Boolean(
    ctx
    && usedInputs.length > 0
    && usedInputs.every((f) => f?.pacsSourceContext === ctx && f?.pacsRole),
  );
  const contributingRoles = allFromSamePacsContext
    ? usedInputs.map((f) => f.pacsRole)
    : [];
  lastT1Run = task === "t1" && outputs.t1 && allFromSamePacsContext
    ? { task, mode, uni, settings, contributingRoles }
    : null;
  refreshPacsSendButton();
}

function invalidatePacsResult() {
  if (!lastT1Run) return;
  lastT1Run = null;
  refreshPacsSendButton();
}

function isPacsSendEligible() {
  const ctx = lastT1Run?.uni?.pacsSourceContext || null;
  return Boolean(
    lastT1Run
    && outputs.t1
    && ctx
    && ctx === activePacsContext
    && !running
    && !pacsPanel?.busy
    && pacsPanel?.canSendToNode(ctx.nodeId, "derivedMR"),
  );
}

function refreshPacsSendButton() {
  const btn = $("#sendPacsBtn");
  if (!btn) return;
  const ctx = lastT1Run?.uni?.pacsSourceContext || null;
  const hasContext = Boolean(
    lastT1Run
    && outputs.t1
    && ctx
    && ctx === activePacsContext
    && pacsPanel?.canSendToNode(ctx.nodeId, "derivedMR"),
  );
  btn.hidden = !hasContext;
  btn.disabled = !isPacsSendEligible();
}

function resetPacsSession() {
  activePacsContext = null;
  lastT1Run = null;
  pacsPanel?.clearSessionState();
  refreshPacsSendButton();
}
function addLink(parent, blob, fname, savesResult = false) {
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);
  const a = document.createElement("a");
  a.href = url;
  a.download = fname;
  a.className = "nd-btn nd-btn-secondary";
  a.textContent = "⬇ " + fname;
  // Saving the session's result from the docked viewer must clear the "not
  // downloaded" state, else loadBidsEntry pops a false eviction prompt (and frees
  // the blob) for a result the user already saved. Only links that actually carry
  // the primary output count.
  if (savesResult)
    a.addEventListener("click", () => {
      if (bidsMode && bidsCurrent && bidsCurrent._state === "done") {
        bidsCurrent._downloaded = true;
        updateBidsActions(bidsCurrent);
      }
    });
  parent.appendChild(a);
  return a;
}

// ---- built-in canvas slice viewer (self-contained, no external deps) -------
function ramp(stops) {
  return (t) => {
    t = Math.max(0, Math.min(1, t));
    const x = t * (stops.length - 1),
      i = Math.floor(x),
      f = x - i;
    const a = stops[i],
      b = stops[Math.min(i + 1, stops.length - 1)];
    return [
      a[0] + (b[0] - a[0]) * f,
      a[1] + (b[1] - a[1]) * f,
      a[2] + (b[2] - a[2]) * f,
    ];
  };
}
const CMAPS = {
  gray: (t) => [t * 255, t * 255, t * 255],
  hot: (t) => [
    Math.min(1, 3 * t) * 255,
    Math.min(1, Math.max(0, 3 * t - 1)) * 255,
    Math.min(1, Math.max(0, 3 * t - 2)) * 255,
  ],
  viridis: ramp([
    [68, 1, 84],
    [59, 82, 139],
    [33, 145, 140],
    [94, 201, 98],
    [253, 231, 37],
  ]),
  plasma: ramp([
    [13, 8, 135],
    [126, 3, 168],
    [204, 71, 120],
    [248, 149, 64],
    [240, 249, 33],
  ]),
};
const planeIdx = { ax: 0, co: 0, sa: 0 }; // current slice index per orthogonal plane

// default slice positions for a freshly shown volume: axial ~2/3 up, others mid
function resetPlanes(dims, affine) {
  const [nx, ny, nz] = anatomicalGrid(dims, affine).dims;
  planeIdx.ax = Math.round(((nz - 1) * 2) / 3);
  planeIdx.co = ny >> 1;
  planeIdx.sa = nx >> 1;
}

// quick stats over non-zero voxels (verbose logging)
function volStats(data) {
  const n = data.length,
    step = Math.max(1, Math.floor(n / 300000));
  const nzv = [];
  let nz = 0,
    min = Infinity,
    max = -Infinity;
  for (let i = 0; i < n; i += step) {
    const v = data[i];
    if (v !== 0 && Number.isFinite(v)) {
      nz++;
      if (v < min) min = v;
      if (v > max) max = v;
      nzv.push(v);
    }
  }
  nzv.sort((a, b) => a - b);
  const med = nzv.length ? nzv[nzv.length >> 1] : 0;
  return {
    nz: nz * step,
    med,
    min: min === Infinity ? 0 : min,
    max: max === -Infinity ? 0 : max,
  };
}

// robust display window for an arbitrary input volume (units unknown)
function robustRange(data) {
  const n = data.length;
  const step = Math.max(1, Math.floor(n / 200000));
  const pos = [];
  for (let i = 0; i < n; i += step) {
    const v = data[i];
    if (v > 0) pos.push(v);
  }
  if (!pos.length) return [0, 1];
  pos.sort((a, b) => a - b);
  const hi = pos[Math.floor(pos.length * 0.99)] || pos[pos.length - 1];
  return [0, hi > 0 ? hi : 1];
}

// Load an input volume into the same slice viewer used for outputs, so inputs
// can be checked visually before/after running.
function previewInput(f, includeResultViews = true, { scroll = true } = {}) {
  if (!f || !f.data || !f.data.length) {
    log(`cannot preview ${f?.name || "?"} (no data, re-add the file)`);
    return;
  }
  const dims = (f.dims || []).slice(0, 3);
  currentPreviewFile = f;
  outputs.__preview = {
    data: f.data,
    dims,
    affine: f.affine,
    label: "INPUT · " + f.name,
    range: robustRange(f.data),
    cmap: "gray",
  };
  const label =
    "INPUT · " +
    f.name +
    (f.role && f.role !== "(ignore)" ? ` (${f.role})` : "");
  // Only offer the in-memory result views alongside the preview when they belong
  // to THIS input's session; a cross-session chip preview must not surface another
  // subject's outputs in the view selector.
  const extra = includeResultViews ? lastViews || [] : [];
  setupViews([["__preview", label], ...extra]);
  resetPlanes(dims, f.affine);
  setViewerVisible(true);
  $("#viewSel").value = "__preview";
  showView("__preview");
  if (scroll && !bidsMode)
    $("#viewerWrap").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function drawPlane(canvas, o, plane, idx) {
  const grid = anatomicalGrid(o.dims, o.affine);
  const [nx, ny, nz] = grid.dims;
  const cmap = CMAPS[$("#cmapSel").value] || CMAPS.gray;
  const [lo, hi] = o.range;
  let w, h, at;
  if (plane === "ax") {
    w = nx;
    h = ny;
    at = (x, y) => o.data[grid.index(x, y, idx)];
  } else if (plane === "co") {
    w = nx;
    h = nz;
    at = (x, y) => o.data[grid.index(x, idx, y)];
  } else {
    w = ny;
    h = nz;
    at = (x, y) => o.data[grid.index(idx, x, y)];
  }
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = at(x, h - 1 - y); // flip so superior/posterior is up
      let r = 0,
        g = 0,
        b = 0;
      if (v > 0 || lo < 0) {
        const c = cmap((v - lo) / (hi - lo));
        r = c[0];
        g = c[1];
        b = c[2];
      }
      const p = (y * w + x) * 4;
      img.data[p] = r;
      img.data[p + 1] = g;
      img.data[p + 2] = b;
      img.data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function drawSlices(o) {
  const [nx, ny, nz] = anatomicalGrid(o.dims, o.affine).dims;
  const maxOf = { ax: nz - 1, co: ny - 1, sa: nx - 1 };
  for (const [p, id] of [
    ["ax", "#slice_ax"],
    ["co", "#slice_co"],
    ["sa", "#slice_sa"],
  ]) {
    planeIdx[p] = Math.max(0, Math.min(maxOf[p], planeIdx[p]));
    const sl = $(id);
    if (sl) {
      sl.max = maxOf[p];
      sl.value = planeIdx[p];
    }
  }
  drawPlane($("#cax"), o, "ax", planeIdx.ax);
  drawPlane($("#cco"), o, "co", planeIdx.co);
  drawPlane($("#csa"), o, "sa", planeIdx.sa);
}

function histSmooth(data, rlo, rhi, nb) {
  const bins = new Float64Array(nb);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v > rlo && v < rhi)
      bins[Math.min(nb - 1, (((v - rlo) / (rhi - rlo)) * nb) | 0)]++;
  }
  return bins.map(
    (_, b) =>
      (bins[Math.max(0, b - 1)] + 2 * bins[b] + bins[Math.min(nb - 1, b + 1)]) /
      4
  );
}

function drawHistogram(o) {
  const c = $("#hist");
  const ctx = c.getContext("2d");
  const W = (c.width = c.clientWidth || 800),
    H = (c.height = 132);
  ctx.clearRect(0, 0, W, H);
  const isT1 = o.label.startsWith("T1");
  const rlo = isT1 ? 400 : o.range[0],
    rhi = isT1 ? 3200 : o.range[1];
  const nb = 150;
  const pad = 20,
    top = 18;
  ctx.font = "11px -apple-system,sans-serif";

  // For T1 views, overlay uncorrected (pre) and B1-corrected (post).
  const series =
    isT1 && outputs.t1 && outputs.t1u
      ? [
          {
            data: outputs.t1u.data,
            color: "#f0b03a",
            fill: false,
            label: "uncorrected",
          },
          {
            data: outputs.t1.data,
            color: "#5aa2ff",
            fill: true,
            label: "B1-corrected",
          },
        ]
      : [{ data: o.data, color: "#5aa2ff", fill: true, label: o.label }];
  const S = series.map((s) => ({ ...s, sm: histSmooth(s.data, rlo, rhi, nb) }));
  let maxc = 0;
  for (const s of S) for (const v of s.sm) maxc = Math.max(maxc, v);
  if (maxc === 0) {
    ctx.fillStyle = "#93a1b0";
    ctx.fillText("no data in range", 12, H / 2);
    return;
  }
  const xOf = (t) => pad + ((t - rlo) / (rhi - rlo)) * (W - pad - 8);
  const binT1 = (b) => rlo + ((b + 0.5) / nb) * (rhi - rlo);

  for (const s of S) {
    ctx.beginPath();
    for (let b = 0; b < nb; b++) {
      const x = xOf(binT1(b)),
        y = H - pad - (s.sm[b] / maxc) * (H - pad - top);
      b === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    if (s.fill) {
      ctx.lineTo(xOf(binT1(nb - 1)), H - pad);
      ctx.lineTo(xOf(binT1(0)), H - pad);
      ctx.closePath();
      ctx.fillStyle = s.color + "cc";
      ctx.fill();
    } else {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  ctx.fillStyle = "#93a1b0";
  ctx.fillText(
    isT1 ? "T1 histogram (brain)" : `${o.label}, brain histogram`,
    pad,
    12
  );
  ctx.fillText(String(Math.round(rlo)), pad, H - 5);
  ctx.textAlign = "right";
  ctx.fillText(String(Math.round(rhi)), W - 5, H - 5);
  ctx.textAlign = "left";

  // legend (top-right)
  let lx = W - 8;
  for (const s of [...S].reverse()) {
    ctx.textAlign = "right";
    ctx.fillStyle = s.color;
    ctx.fillText(s.label, lx, 12);
    lx -= ctx.measureText(s.label).width + 22;
    ctx.fillRect(lx + 6, 4, 10, 8);
  }
  ctx.textAlign = "left";

  if (!isT1) return;
  // WM/GM peaks detected dynamically (field-agnostic: works at 3T and 7T) as the
  // two most prominent modes of the corrected (post) T1 distribution. Lower T1 is
  // white matter, higher is grey matter, true at every field strength.
  const post = S[S.length - 1].sm;
  const modes = topTwoModes(post, nb, binT1);
  const labels = modes.length === 2 ? ["WM", "GM"] : ["peak"];
  const cols = ["#7cd6ff", "#ffd479"];
  modes.forEach((m, i) => {
    const t = binT1(m);
    const x = xOf(t);
    ctx.strokeStyle = cols[i];
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, H - pad);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = cols[i];
    ctx.fillText(
      `${labels[i]} ~${Math.round(t)}`,
      Math.min(x + 4, W - 74),
      top + 6
    );
  });
}

// The (up to) two most prominent local maxima of a smoothed histogram, returned
// as bin indices sorted low→high T1, requiring a minimum peak height and
// separation so noise ripples aren't picked.
function topTwoModes(sm, nb, binT1) {
  let maxc = 0;
  for (const v of sm) if (v > maxc) maxc = v;
  if (maxc === 0) return [];
  const minH = 0.12 * maxc; // ignore tiny ripples
  const minSepMs = 250; // WM and GM must be at least this far apart
  const cands = [];
  for (let b = 2; b < nb - 2; b++) {
    if (
      sm[b] >= minH &&
      sm[b] > sm[b - 1] &&
      sm[b] >= sm[b + 1] &&
      sm[b] > sm[b - 2] &&
      sm[b] >= sm[b + 2]
    )
      cands.push(b);
  }
  cands.sort((a, b) => sm[b] - sm[a]); // strongest first
  const picks = [];
  for (const b of cands) {
    if (picks.every((p) => Math.abs(binT1(p) - binT1(b)) > minSepMs))
      picks.push(b);
    if (picks.length === 2) break;
  }
  return picks.sort((a, b) => a - b); // low T1 (WM) first
}

// Sanity-check the relative B1 map: a real B1+ transmit field sits near 1.0 and
// varies smoothly. If it is far from 1.0 or wildly non-uniform, the "B1 map" is
// probably a magnitude/anatomical image or the wrong units, and the corrected T1
// is invalid; warn and point the user to the uncorrected T1.
function b1SanityWarn(task) {
  const w = $("#viewWarn");
  if (!w) return;
  const o = outputs.b1;
  if (!o || !o.data) {
    w.hidden = true;
    return;
  }
  const d = o.data,
    n = d.length,
    step = Math.max(1, Math.floor(n / 300000)),
    v = [];
  for (let i = 0; i < n; i += step) {
    const x = d[i];
    if (x > 0 && Number.isFinite(x)) v.push(x);
  }
  if (v.length < 100) {
    w.hidden = true;
    return;
  }
  v.sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(v.length * p))];
  const med = q(0.5),
    spread = med > 0 ? (q(0.9) - q(0.1)) / med : 99;
  // A real B1+ transmit field sits near 1.0. The median is the reliable tell for
  // a magnitude/anatomical image or wrong units. Spread alone is not: a genuine
  // 7T field with cerebellar/temporal drop-out can reach ~0.9, so only treat a
  // very high spread as suspicious when the median is also off (avoids flagging
  // legitimate strong-but-smooth 7T inhomogeneity).
  const bad =
    med < 0.5 || med > 1.7 || (spread > 1.0 && (med < 0.75 || med > 1.3));
  if (bad) {
    const advise =
      task === "b1only"
        ? `This B1 map is unlikely to give a valid correction; check that you selected a flip-angle map (not an anatomical/magnitude image) and the correct B1 type.`
        : `The B1-corrected T1 is likely invalid. Switch the View to <b>T1 uncorrected</b> (also in the downloads), or supply a proper B1 map.`;
    w.innerHTML =
      `<b>⚠ This B1 map does not look like a B1⁺ field</b> (relative B1 median ${med.toFixed(
        2
      )}; a real transmit field sits near 1.0 and varies smoothly). ` +
      `The input may be a magnitude/anatomical image rather than a flip-angle map, or the units/type are wrong. ` +
      advise;
    w.hidden = false;
    log(
      `⚠ B1 sanity: relative B1 median ${med.toFixed(
        2
      )} (expected ~1.0); this does not look like a B1⁺ field.`
    );
  } else {
    w.hidden = true;
  }
}

function showView(key) {
  for (const [index, button] of [
    ...$("#resultList").querySelectorAll(".nd-view-btn"),
  ].entries()) {
    const outputKey = [...$("#downloads").querySelectorAll("[data-output]")][
      index
    ]?.dataset.output;
    button.classList.toggle("active", outputKey === key);
    button.setAttribute("aria-pressed", String(outputKey === key));
  }
  const o = outputs[key];
  if (!o) return;
  curKey = key;
  if (o.cmap && CMAPS[o.cmap]) $("#cmapSel").value = o.cmap; // per-view default colormap
  $("#viewStat").textContent = `${o.label} · ${o.dims.join("×")} · window [${
    o.range[0]
  }, ${o.range[1]}]`;
  drawSlices(o);
  drawHistogram(o);
}
$("#histogramPanel").addEventListener("toggle", () => {
  if ($("#histogramPanel").open && outputs[curKey]) drawHistogram(outputs[curKey]);
});
$("#viewSel").onchange = () => showView($("#viewSel").value);
$("#cmapSel").onchange = () => {
  const o = outputs[curKey];
  if (o) drawSlices(o);
};
// per-plane sliders
for (const [p, id] of [
  ["ax", "#slice_ax"],
  ["co", "#slice_co"],
  ["sa", "#slice_sa"],
]) {
  const sl = $(id);
  if (!sl) continue;
  sl.oninput = () => {
    planeIdx[p] = +sl.value;
    const o = outputs[curKey];
    if (o) drawSlices(o);
  };
}
// mouse-wheel over any panel scrolls that plane
for (const [cid, p] of [
  ["#cax", "ax"],
  ["#cco", "co"],
  ["#csa", "sa"],
]) {
  const cv = $(cid);
  if (!cv) continue;
  cv.addEventListener(
    "wheel",
    (e) => {
      const o = outputs[curKey];
      if (!o) return;
      e.preventDefault();
      planeIdx[p] += e.deltaY > 0 ? 1 : -1;
      drawSlices(o);
    },
    { passive: false }
  );
}
// redraw slices + histogram when the viewport (and so the docked column) resizes,
// so the histogram re-fits its container dynamically
let _viewerResizeT;
window.addEventListener("resize", () => {
  clearTimeout(_viewerResizeT);
  _viewerResizeT = setTimeout(() => {
    const o = outputs[curKey];
    if (o && !$("#viewerWrap").hidden) {
      drawSlices(o);
      drawHistogram(o);
    }
  }, 150);
});

// ---- BIDS batch mode -------------------------------------------------------
// Index a BIDS dataset, list every subject/session with role-matching status,
// and run them one at a time through the existing pipeline/viewer. Only one
// entry is ever held in memory: loading the next frees the previous.
let bidsIndex = null,
  bidsMode = false,
  bidsCurrent = null,
  bidsLoading = false,
  bidsLoadToken = 0;
const baseName = (p) => (p || "").split("/").pop();
const entryLabel = (s) => [s._sub, s.id, s.group].filter(Boolean).join(" · ");

// ---- input-mode toggle (single vs BIDS are mutually exclusive) ------------
function syncModeButtons() {
  $("#modeSingle").classList.toggle("active", appMode === "single");
  $("#modeBids").classList.toggle("active", appMode === "bids");
  $("#modeSingle").setAttribute("aria-pressed", appMode === "single");
  $("#modeBids").setAttribute("aria-pressed", appMode === "bids");
}
function applyModeVisibility() {
  const bids = appMode === "bids";
  $("#drop").hidden = bids;
  $("#dicomRow").hidden = bids;
  $("#bidsRow").hidden = !bids;
  syncModeButtons();
}
function setAppMode(mode) {
  if (mode === appMode) return;
  if (running) {
    log("Stop the current run before switching modes.");
    return;
  }
  if (bidsMode) closeBids();
  revokeDownloadUrls();
  clearOutputs();
  lastViews = null;
  bidsCurrent = null;
  state.files = [];
  state.jsons = [];
  $("#downloads").innerHTML = "";
  setViewerVisible(false);
  const wb = $("#warnings");
  if (wb) {
    wb.innerHTML = "";
    wb.hidden = true;
  }
  freeWorker();
  renderTable();
  appMode = mode;
  applyModeVisibility();
  refreshRunState();
  log(
    mode === "bids"
      ? "Switched to BIDS directory mode. Choose a BIDS dataset root."
      : "Switched to single-dataset mode."
  );
}
$("#modeSingle").onclick = () => setAppMode("single");
$("#modeBids").onclick = () => setAppMode("bids");
applyModeVisibility();

function bidsShowPlaceholder() {
  setViewerVisible(false);
  $("#emptyState").textContent =
    "Load or calculate a BIDS session to view it here.";
  $("#downloads").replaceChildren();
  results.render();
  $("#viewWarn").hidden = true;
}

$("#bidsInput").onchange = (e) => loadBidsDirectory(e.target.files);
$("#bidsClose").onclick = closeBids;
$("#bidsNext").onclick = calculateNextBidsEntry;
// Apply a session's per-session options (extend-FOV / fallback / denoise β) plus the
// batch verbose toggle to the shared run controls, right before it is run.
function applyBidsSessionOptions(ses) {
  if ($("#extendFov")) $("#extendFov").checked = !!ses._extendFov;
  if ($("#fallbackUncorr")) $("#fallbackUncorr").checked = !!ses._fallback;
  if ($("#reg")) $("#reg").value = ses._reg;
  if ($("#verbose") && $("#bidsVerbose"))
    $("#verbose").checked = $("#bidsVerbose").checked;
}
// The toolbar option controls are BATCH DEFAULTS: changing one re-seeds every
// not-yet-run session and re-renders it (per-session controls still override).
function reseedBidsDefaults() {
  if (!bidsIndex || !bidsIndex._flat) return;
  for (const s of bidsIndex._flat) {
    if (s._state === "pending") {
      s._extendFov = !!$("#bidsExtendFov").checked;
      s._fallback = !!$("#bidsFallback").checked;
      s._reg = +$("#bidsReg").value || 6;
      if (s._el) rerenderBidsSession(s);
    }
  }
}
$("#bidsExtendFov").onchange = reseedBidsDefaults;
$("#bidsFallback").onchange = reseedBidsDefaults;
$("#bidsReg").onchange = reseedBidsDefaults; // change (not input) to avoid re-rendering the tree per keystroke
$("#bidsVerbose").onchange = () => {
  if ($("#verbose")) $("#verbose").checked = $("#bidsVerbose").checked;
};

function closeBids() {
  bidsLoadToken += 1;
  bidsLoading = false;
  if (running) stopProcessing();
  setViewerVisible(false);

  if (bidsIndex?._flat)
    for (const s of bidsIndex._flat)
      if (s._dlUrl) {
        try {
          URL.revokeObjectURL(s._dlUrl);
        } catch (e) {
          /* */
        }
        s._dlUrl = null;
      }
  bidsMode = false;
  bidsCurrent = null;
  bidsIndex = null;
  applyPreset("7T");
  buildForm($("#b1Grid"), B1_SPEC, "b1");
  // free the loaded session (outputs, inputs, worker heap) and reset the viewer
  clearOutputs();
  state.files = [];
  state.jsons = [];
  lastViews = null;
  revokeDownloadUrls();
  $("#downloads").innerHTML = "";
  setViewerVisible(false);
  const wb = $("#warnings");
  if (wb) {
    wb.innerHTML = "";
    wb.hidden = true;
  }
  freeWorker();
  renderTable();
  $("#bidsPanel").hidden = true;
  $("#bidsTree").innerHTML = "";
  log("BIDS mode closed.");
}

function loadBidsDirectory(fileList) {
  bidsLoadToken += 1;
  bidsLoading = false;
  const entries = [];
  for (const f of [...fileList]) {
    const path = bidsPath(f.webkitRelativePath || f._webkitRelativePath || f.name);
    if (path) entries.push({ path, file: f });
  }
  let idx;
  try {
    idx = indexBids(entries);
  } catch (err) {
    log("BIDS: could not index this directory: " + err);
    return;
  }
  if (!idx.nSubjects) {
    log("BIDS: no sub-* subjects found here. Point at a BIDS dataset root.");
    return;
  }
  bidsIndex = idx;
  bidsMode = true;
  bidsCurrent = null;
  bidsIndex._flat = [];
  for (const sub of idx.subjects)
    for (const ses of sub.sessions) {
      ses._sub = sub.id;
      ses._roles = { ...ses.roles };
      ses._state = "pending";
      bidsIndex._flat.push(ses);
    }
  const runnable = bidsIndex._flat.filter(
    (s) => s.runnable.t1 || s.runnable.b1only || s.runnable.denoise
  ).length;
  $(
    "#bidsSummary"
  ).textContent = `${idx.nSubjects} subject(s) · ${idx.nSessions} session(s) · ${runnable} runnable`;
  renderBidsTree();
  $("#bidsPanel").hidden = false;
  bidsShowPlaceholder();
  $("#bidsPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  log(
    `BIDS: indexed ${idx.nSubjects} subject(s), ${idx.nSessions} session(s); ${runnable} runnable.`
  );
}

function renderBidsTree() {
  const tree = $("#bidsTree");
  tree.innerHTML = "";
  for (const sub of bidsIndex.subjects) {
    const det = document.createElement("details");
    det.className = "nd-sidebar-section";
    det.open = bidsIndex.subjects.length <= 6;
    const sum = document.createElement("summary");
    sum.textContent = `${sub.id}, ${sub.sessions.length} session(s)`;
    sum.className = "nd-section-title";
    det.appendChild(sum);
    for (const ses of sub.sessions) det.appendChild(renderBidsSession(ses));
    tree.appendChild(det);
  }
}

const BIDS_ROLES = [
  ["UNI", "UNI"],
  ["INV1", "INV1"],
  ["INV2", "INV2"],
  ["B1SOURCE", "B1 source"],
];

const roleLabel = (rk) =>
  ({ UNI: "UNI", INV1: "INV1", INV2: "INV2", B1SOURCE: "B1 source" }[rk] || rk);
function bidsInitSession(ses) {
  if (ses._task === undefined)
    ses._task = ses.runnable.t1
      ? "t1"
      : ses.runnable.b1only
      ? "b1only"
      : ses.runnable.denoise
      ? "denoise"
      : null;
  if (ses._editRole === undefined) ses._editRole = "UNI";
  // per-session processing options (seeded from the toolbar batch defaults)
  if (ses._extendFov === undefined)
    ses._extendFov = !!($("#bidsExtendFov") && $("#bidsExtendFov").checked);
  if (ses._fallback === undefined)
    ses._fallback = !!($("#bidsFallback") && $("#bidsFallback").checked);
  if (ses._reg === undefined)
    ses._reg = ($("#bidsReg") ? +$("#bidsReg").value : 6) || 6;
}
function bidsTasks(ses) {
  const t = [];
  if (ses.runnable.t1) t.push(["t1", "Make T1 map"]);
  if (ses.runnable.b1only) t.push(["b1only", "SA2RAGE → B1 map"]);
  if (ses.runnable.denoise) t.push(["denoise", "Denoise UNI → UNI-DEN"]);
  return t;
}
function bidsRecomputeRunnable(ses) {
  const has = (rk) => !!ses._roles[rk];
  ses.runnable = {
    t1: has("UNI") && has("INV2") && has("B1SOURCE"),
    denoise: has("UNI") && has("INV1") && has("INV2"),
    b1only:
      has("UNI") && has("INV2") && has("B1SOURCE") && ses.b1kind === "sa2rage",
  };
  const tasks = bidsTasks(ses).map((x) => x[0]);
  if (!tasks.includes(ses._task)) ses._task = tasks[0] || null;
}
function fillReassign(ses, sel) {
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "(none)";
  sel.appendChild(none);
  const cur = ses._roles[ses._editRole];
  for (const f of ses.files || []) {
    const o = document.createElement("option");
    o.value = f.path;
    o.textContent = baseName(f.path);
    if (cur && cur.path === f.path) o.selected = true;
    sel.appendChild(o);
  }
}
function rerenderBidsSession(ses) {
  const old = ses._el; // capture BEFORE render (renderBidsSession reassigns ses._el)
  const fresh = renderBidsSession(ses);
  if (old && old.parentNode) old.parentNode.replaceChild(fresh, old);
}
function bidsAssignRole(ses, rk, file) {
  if (["loading", "running"].includes(ses._state)) {
    log(`BIDS: ${entryLabel(ses)} is being processed, Stop it before changing its roles.`);
    rerenderBidsSession(ses);
    return;
  }
  ses._roles[rk] = file;
  if (rk === "B1SOURCE") {
    ses.b1kind = file
      ? /tb1srge|sa2rage/i.test(file.path)
        ? "sa2rage"
        : "b1map"
      : ses.b1kind;
    ses._userParams?.delete("b1_type"); // they were for the other file
    ses._userParams?.delete("b1_refangle");
  }
  // Refresh only THIS role's status, from an actual filename check so a mismatched
  // hand-pick is flagged (warn) rather than shown as a validated green chip. Other
  // roles' statuses stay intact.
  ses.status = {
    ...ses.status,
    [rk]: file
      ? roleFits(rk, file.path)
        ? { state: "ok", reason: "manually assigned" }
        : {
            state: "warn",
            reason: `manually assigned; ${baseName(
              file.path
            )} does not look like a ${roleLabel(rk)}`,
          }
      : { state: "missing", reason: "not assigned" },
  };
  // Reassigning inputs invalidates any computed result. If it is done but unsaved,
  // offer to download it before it is discarded, then free its blob (previously it
  // leaked and became UI-unreachable with no prompt).
  if (["loaded", "done", "unloaded", "error"].includes(ses._state)) {
    if (ses._dlUrl) {
      let triggered = false;
      if (
        !ses._downloaded &&
        confirm(
          `Reassigning ${roleLabel(
            rk
          )} discards the computed result for ${entryLabel(ses)} (${
            ses._dlName
          }), which has not been downloaded. Download it first?`
        )
      ) {
        bidsDownload(ses);
        triggered = true;
      }
      if (triggered) deferRevoke(ses._dlUrl);
      else {
        try {
          URL.revokeObjectURL(ses._dlUrl);
        } catch (e) {
          /* */
        }
      }
      ses._dlUrl = null;
    }
    ses._state = "pending"; // inputs changed, recompute
    if (bidsCurrent === ses) {
      // Clear stale loaded inputs so the main Compute button cannot run the previous file.
      bidsCurrent = null;
      state.files = [];
      state.jsons = [];
      clearOutputs();
      revokeDownloadUrls();
      if ($("#downloads")) $("#downloads").innerHTML = "";
      renderTable();
      refreshRunState();
    }
  }
  // Keep the index-time warnings (they may flag a real problem with an untouched
  // role) but mark them possibly-stale instead of wiping them silently.
  ses._edited = true;
  bidsRecomputeRunnable(ses);
  rerenderBidsSession(ses);
}
function bidsChipClick(ses, rk, rlabel) {
  previewBidsRole(ses, rk, rlabel);
  ses._editRole = rk;
  if (ses._el)
    ses._el
      .querySelectorAll(".chip")
      .forEach((c) => c.classList.toggle("active", c.dataset.rk === rk));
  const rn = ses._el && ses._el.querySelector(".bids-reassign b");
  if (rn) rn.textContent = roleLabel(rk);
  if (ses._reassignSel) fillReassign(ses, ses._reassignSel);
}

function renderBidsSession(ses) {
  bidsInitSession(ses);
  const box = document.createElement("div");
  box.className = "nd-section-content";
  ses._el = box;
  if (bidsCurrent === ses) box.classList.add("current");
  const anyTask = !!(
    ses.runnable.t1 ||
    ses.runnable.b1only ||
    ses.runnable.denoise
  );
  const title = document.createElement("div");
  title.className = "lbl";
  title.textContent = entryLabel(ses) + (anyTask ? "" : ", not runnable");
  box.appendChild(title);
  // clickable role chips: preview on the right + pick which role the reassign menu edits
  const roles = document.createElement("div");
  roles.className = "nd-field";
  for (const [rk, rlabel] of BIDS_ROLES) {
    const st = ses.status[rk] || { state: "missing" };
    const chosen = ses._roles[rk];
    const cls = !chosen ? "miss" : st.state === "ok" ? "ok" : "warn";
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "nd-btn nd-btn-secondary chip " + cls;
    chip.dataset.rk = rk;
    chip.textContent = `${rlabel}: ${
      chosen ? baseName(chosen.path) : "(none)"
    }`;
    if (rk === ses._editRole) chip.classList.add("active");
    chip.title =
      (st.reason ? st.reason + "  ·  " : "") +
      (chosen
        ? "click to preview and reassign this role"
        : "click to reassign this role");
    chip.onclick = () => bidsChipClick(ses, rk, rlabel);
    roles.appendChild(chip);
  }
  box.appendChild(roles);
  // controls: task selector + reassign menu (follows the active chip)
  const ctrl = document.createElement("div");
  ctrl.className = "nd-field bids-reassign";
  const tasks = bidsTasks(ses);
  if (tasks.length) {
    const tl = document.createElement("label");
    tl.textContent = "Task: ";
    const tsel = document.createElement("select");
    for (const [v, lbl] of tasks) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = lbl;
      if (v === ses._task) o.selected = true;
      tsel.appendChild(o);
    }
    tsel.onchange = () => {
      ses._task = tsel.value;
      rerenderBidsSession(ses);
    }; // re-render so the task-specific options update
    tl.appendChild(tsel);
    ctrl.appendChild(tl);
  }
  // task-contextual per-session options
  const mkChk = (labelTxt, checked, onToggle, title) => {
    const l = document.createElement("label");
    l.className = "nd-check";
    if (title) l.title = title;
    const c = document.createElement("input");
    c.type = "checkbox";
    c.checked = checked;
    c.onchange = () => onToggle(c.checked);
    l.appendChild(c);
    l.appendChild(document.createTextNode(" " + labelTxt));
    ctrl.appendChild(l);
  };
  if (ses._task === "t1") {
    if (ses.b1kind === "b1map")
      mkChk(
        "extend B1 FOV",
        ses._extendFov,
        (v) => {
          ses._extendFov = v;
        },
        "Extend a too-small B1 map to the whole brain (filled regions are estimates)."
      );
    mkChk(
      "fill non-converged",
      ses._fallback,
      (v) => {
        ses._fallback = v;
      },
      "Fill non-converged T1 voxels (mostly CSF / long-T1) with the uncorrected T1."
    );
  }
  if (ses._task === "denoise") {
    const l = document.createElement("label");
    l.className = "nd-check";
    l.title = "Denoise strength (larger removes more background).";
    l.appendChild(document.createTextNode("denoise β "));
    const n = document.createElement("input");
    n.type = "number";
    n.value = ses._reg;
    n.step = "1";
    n.min = "1";
    n.setAttribute("aria-label", "Denoise strength");
    n.oninput = () => {
      ses._reg = +n.value || 6;
    };
    l.appendChild(n);
    ctrl.appendChild(l);
  }
  const rl = document.createElement("label");
  rl.className = "nd-field bids-reassign";
  rl.appendChild(document.createTextNode("Reassign "));
  const rn = document.createElement("b");
  rn.textContent = roleLabel(ses._editRole);
  rl.appendChild(rn);
  rl.appendChild(document.createTextNode(": "));
  const rsel = document.createElement("select");
  ses._reassignSel = rsel;
  fillReassign(ses, rsel);
  rsel.onchange = () =>
    bidsAssignRole(
      ses,
      ses._editRole,
      (ses.files || []).find((f) => f.path === rsel.value) || null
    );
  rl.appendChild(rsel);
  ctrl.appendChild(rl);
  box.appendChild(ctrl);
  // warnings (index-time QC; flagged stale once the user has hand-edited roles)
  if (ses.warnings?.length) {
    const note = ses._edited
      ? "Roles edited by hand; these notes may be stale."
      : "";
    const w = document.createElement("div");
    w.className = "nd-message warning";
    w.replaceChildren(
      ...[note, ...ses.warnings].filter(Boolean).map((text) => {
        const line = document.createElement("div");
        line.textContent = "⚠ " + text;
        return line;
      })
    );
    box.appendChild(w);
  }
  // actions
  const act = document.createElement("div");
  act.className = "nd-field";
  ses._actEl = act;
  box.appendChild(act);
  const status = document.createElement("span");
  status.className = "bids-status";
  ses._statusEl = status;
  box.appendChild(status);
  updateBidsActions(ses);
  updateBidsStatus(ses);
  return box;
}

function updateBidsStatus(ses) {
  if (!ses._statusEl) return;
  const m = {
    pending: "",
    loading: "⋯ loading…",
    loaded: "● loaded, press Compute",
    running: "⋯ processing…",
    done: "✓ done, result in the viewer",
    error: "✖ error",
    unloaded: "✓ saved & unloaded",
  };
  ses._statusEl.textContent = m[ses._state] || "";
}

// Rebuild the per-session buttons for the current state.
function updateBidsActions(ses) {
  const act = ses._actEl;
  if (!act) return;
  act.innerHTML = "";
  const mk = (txt, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "nd-btn nd-btn-secondary";
    b.textContent = txt;
    b.onclick = fn;
    act.appendChild(b);
    return b;
  };
  const dlLink = () => {
    if (!ses._dlUrl) return;
    const a = document.createElement("a");
    a.href = ses._dlUrl;
    a.download = ses._dlName;
    a.textContent = (ses._downloaded ? "⬇ " : "⬇ Download ") + ses._dlName;
    a.title = ses._downloaded ? "already downloaded" : "not downloaded yet";
    a.onclick = () => {
      ses._downloaded = true;
    };
    act.appendChild(a);
  };
  if (ses._state === "running") {
    const s = document.createElement("span");
    s.className = "bids-status";
    s.textContent = "processing… (Stop to cancel)";
    act.appendChild(s);
    return;
  }
  if (ses._state === "done") {
    dlLink();
    mk("👁 View", () => viewBidsResult(ses));
    mk("Download & unload", () => downloadUnloadBids(ses));
    return;
  }
  if (ses._state === "unloaded") {
    dlLink();
    mk("⚙ Recalculate", () => calculateBidsEntry(ses));
    return;
  }
  // pending / loaded / error
  mk("load & edit", () => loadBidsEntry(ses, { scroll: false }));
  if (!bidsTasks(ses).length) {
    const s = document.createElement("span");
    s.className = "bids-status";
    s.textContent = "not runnable (missing inputs)";
    act.appendChild(s);
    return;
  }
  const label =
    ses._task === "b1only"
      ? "⚙ Calculate B1 map"
      : ses._task === "denoise"
      ? "⚙ Calculate UNI-DEN"
      : "⚙ Calculate T1 map";
  mk(label, () => calculateBidsEntry(ses));
}

// Preview one of a session's role images (UNI/INV1/INV2/B1) in the docked right
// viewer. Uses the already-loaded copy when this session is current; otherwise
// reads the file on demand (no need to load/run the whole session).
async function previewBidsRole(ses, rk, rlabel) {
  const f = ses._roles[rk];
  if (!f) {
    log(`BIDS: no ${rlabel} file for ${entryLabel(ses)}.`);
    return;
  }
  const appRole =
    rk === "B1SOURCE" ? (ses.b1kind === "sa2rage" ? "SA2RAGE" : "B1 map") : rk;
  if (bidsCurrent === ses) {
    const got = state.files.find((x) => x.role === appRole);
    if (got && got.data && got.data.length) {
      previewInput(got);
      return;
    }
  }
  try {
    $("#viewStat").textContent = `reading ${baseName(f.path)} …`;
    const buf = await f.file.arrayBuffer();
    const nii = await readNifti(buf);
    // Reading another session's file on demand: its result is not in memory, so
    // do not append lastViews (which belongs to whatever session is current).
    previewInput(
      {
        name: baseName(f.path),
        dims: nii.dims,
        affine: nii.affine,
        data: nii.data,
        role: appRole,
      },
      false
    );
  } catch (e) {
    log(`BIDS: could not preview ${baseName(f.path)}: ${e}`);
  }
}

// Load one entry's files + parameters into the shared pipeline. Frees whatever
// was loaded before, so only one session is ever in memory.
async function loadBidsEntry(ses, opts = {}) {
  if (running) {
    log("BIDS: a run is in progress, Stop it first.");
    return false;
  }
  if (bidsLoading) {
    log("BIDS: a session is still loading, one moment.");
    return false;
  }
  bidsLoading = true;
  refreshRunState({ preserveStatus: true });
  const loadToken = ++bidsLoadToken;
  const isCurrentLoad = () => loadToken === bidsLoadToken && bidsMode && bidsCurrent === ses;
  const scroll = opts.scroll !== false;
  // starting a different session unloads the previous done result (and frees its
  // download blob). Prompt to download it first if it hasn't been saved.
  if (bidsCurrent && bidsCurrent !== ses && bidsCurrent._state === "done") {
    const prev = bidsCurrent;
    let triggered = false;
    if (
      prev._dlUrl &&
      !prev._downloaded &&
      confirm(
        `The result for ${entryLabel(prev)} (${
          prev._dlName
        }) has not been downloaded and will be freed to make room for the next session. Download it now?`
      )
    ) {
      bidsDownload(prev);
      triggered = true;
    }
    if (prev._dlUrl) {
      // If we just kicked off a download, defer the revoke so it isn't aborted;
      // otherwise the blob is unused and can be freed now.
      if (triggered) deferRevoke(prev._dlUrl);
      else {
        try {
          URL.revokeObjectURL(prev._dlUrl);
        } catch (e) {
          /* */
        }
      }
      prev._dlUrl = null;
    }
    prev._state = prev._downloaded ? "unloaded" : "pending";
    updateBidsStatus(prev);
    updateBidsActions(prev);
  }
  bidsCurrent = ses;
  revokeDownloadUrls();
  clearOutputs();
  lastViews = null;
  state.files = [];
  state.jsons = [];
  state.userParams = ses._userParams ||= new Map();
  bidsShowPlaceholder();
  if (ses._dlUrl) {
    try {
      URL.revokeObjectURL(ses._dlUrl);
    } catch (e) {
      /* */
    }
    ses._dlUrl = null;
  }
  for (const s of bidsIndex._flat)
    if (s._el) s._el.classList.toggle("current", s === ses);
  ses._state = "loading";
  updateBidsStatus(ses);
  updateBidsActions(ses);
  try {
    let b1type = "tfl";
    for (const rk of ["UNI", "INV1", "INV2", "B1SOURCE"]) {
      const f = ses._roles[rk];
      if (!f) continue;
      let role;
      if (rk === "B1SOURCE") {
        role = ses.b1kind === "sa2rage" ? "SA2RAGE" : "B1 map";
        b1type = /tb1tfl/i.test(f.path)
          ? "tfl"
          : /tb1map/i.test(f.path)
          ? "percent"
          : "tfl";
      } else role = rk;
      const buf = await f.file.arrayBuffer();
      if (!isCurrentLoad()) return false;
      const nii = await readNifti(buf);
      if (!isCurrentLoad()) return false;
      let inputNames = null;
      if (f.second && (nii.dims[3] || 1) === 1) {
        // the SA2RAGE's other image
        const otherBuf = await f.second.file.arrayBuffer();
        if (!isCurrentLoad()) return false;
        const other = await readNifti(otherBuf);
        if (!isCurrentLoad()) return false;
        if (!sameVoxelGrid(voxelGrid(nii), voxelGrid(other)))
          throw new Error("the two SA2RAGE images are not on the same voxel grid");
        const both = new Float32Array(2 * nii.data.length);
        both.set(nii.data);
        both.set(other.data, nii.data.length);
        nii.data = both;
        nii.dims = [...nii.dims.slice(0, 3), 2];
        inputNames = [baseName(f.path), baseName(f.second.path)];
      }
      state.files.push({
        name: baseName(f.path),
        inputNames,
        size: f.file.size,
        dims: nii.dims,
        affine: nii.affine,
        data: nii.data,
        role,
        bids: true,
      });
    }
    for (const sc of ses.sidecars || []) {
      try {
        const text = await sc.file.text();
        if (!isCurrentLoad()) return false;
        state.jsons.push({
          name: baseName(sc.path),
          json: JSON.parse(text),
        });
      } catch (e) {
        /* ignore */
      }
    }
    if (!isCurrentLoad()) return false;
    // Reset the parameter form to a field-appropriate preset FIRST, so values never
    // leak from the previous session; then overlay this session's sidecar values.
    // Coerce first: real sidecars sometimes store MagneticFieldStrength as a
    // string ("7", "6.98"), which Number.isFinite() would reject and silently
    // fall back to the 3T preset for a 7T scan.
    const b0 = state.jsons
      .map((j) => parseFloat(j.json.MagneticFieldStrength))
      .find((v) => Number.isFinite(v));
    const preset = state.userParams.get("preset");
    applyPreset(preset || (b0 && b0 >= 6.5 ? "7T" : "3T"), { preserveUser: true });
    if ($("#t1slope")) $("#t1slope").value = "0";
    if (state.jsons.length && !preset) {
      applySidecars(state.jsons);
      $("#paramSource").value = "json";
    } else if (!preset)
      $("#paramSrcNote").textContent =
        (b0 && b0 >= 6.5 ? "7T" : "3T") + " preset (no sidecars)";
    buildForm($("#b1Grid"), B1_SPEC, "b1");
    if (ses.b1kind !== "sa2rage" && $("#b1_type")) $("#b1_type").value = b1type;
    for (const [key, value] of state.userParams) {
      const el = MP_SPEC.some(([k]) => k === key) ? $(`#mp_${key}`) : $(`#${key}`);
      if (el) el.value = value;
    }
    fillB1Angle();
    applyBidsSessionOptions(ses); // this session's extend-FOV / fallback / denoise β
    $("#taskSel").value =
      ses._task ||
      (ses.runnable.t1 ? "t1" : ses.runnable.denoise ? "denoise" : "t1");
    renderTable();
    refreshRunState();
    ses._state = "loaded";
    updateBidsStatus(ses);
    updateBidsActions(ses);
    log(
      `BIDS: loaded ${entryLabel(ses)} (${state.files
        .map((f) => f.role)
        .join(", ")}${
        state.jsons.length
          ? "; params from " + state.jsons.length + " sidecar(s)"
          : ""
      }).`
    );
    // show the input on the right immediately (no page scroll); user can click other roles to preview them
    const uniFile = state.files.find((f) => f.role === "UNI") || state.files[0];
    if (uniFile) previewInput(uniFile);
    void scroll;
    return true;
  } catch (err) {
    if (!isCurrentLoad()) return false;
    ses._state = "error";
    updateBidsStatus(ses);
    updateBidsActions(ses);
    log(`BIDS: failed to load ${entryLabel(ses)}: ${err}`);
    return false;
  } finally {
    if (loadToken === bidsLoadToken) {
      bidsLoading = false;
      refreshRunState({ preserveStatus: true });
    }
  }
}

// One click: load this session (params from its JSON sidecars + preset defaults)
// and run it. TRFLASH comes from RepetitionTimeExcitation in the sidecar when present, else the current preset.
async function calculateBidsEntry(ses) {
  if (running) {
    log("BIDS: a run is already in progress, Stop it first.");
    return;
  }
  if (bidsLoading) {
    log("BIDS: a session is still loading, one moment.");
    return;
  }
  const ok = await loadBidsEntry(ses, { scroll: false });
  if (!ok) return;
  const sel = refreshRunState();
  const known =
    sel.task === "denoise" ||
    state.sidecarParamCount ||
    ["preset", ...MP_SPEC.map(([key]) => key)].some((key) => state.userParams.has(key));
  const err = known
    ? validateBeforeRun(sel)
    : "no MP2RAGE sidecar goes with these images. Enter the sequence parameters or pick a preset, then press Calculate again.";
  if ($("#run").disabled || err) {
    log(
      `BIDS: cannot calculate ${entryLabel(ses)}${
        err ? ": " + err : " (missing inputs)."
      }`
    );
    ses._state = "error";
    updateBidsStatus(ses);
    updateBidsActions(ses);
    return;
  }
  ses._state = "running";
  updateBidsStatus(ses);
  updateBidsActions(ses);
  $("#run").click(); // reuse the validated run path; onResult → bidsRunComplete
}

function bidsOutName(ses, task) {
  const stem = ses._sub + (ses.id ? "_" + ses.id : "");
  if (task === "denoise") return `${stem}_desc-denoised_UNIT1.nii.gz`;
  if (task === "b1only") return `${stem}_B1map.nii.gz`;
  return `${stem}_T1map.nii.gz`;
}

// Revoke a blob URL that was just handed to a click()-triggered download on a
// later tick. Revoking synchronously right after a.click() can abort the still-
// queued download (the browser has not finished reading the blob yet), which on
// Firefox/Safari and multi-MB files silently loses the file. A short defer lets
// the download task grab the blob first, then frees it.
function deferRevoke(url) {
  if (!url) return;
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch (e) {
      /* */
    }
  }, 4000);
}

// Light sanity check that a manually reassigned file plausibly matches the role,
// so a hand-picked mismatch is flagged rather than shown as a validated green chip.
function roleFits(rk, path) {
  const b = String(path || "").toLowerCase();
  if (rk === "UNI") return /unit1|_uni|uniden|mp2rage|_t1w/.test(b);
  if (rk === "INV1") return /inv-?1/.test(b) || /_mp2rage/.test(b);
  if (rk === "INV2") return /inv-?2/.test(b) || /_mp2rage/.test(b);
  if (rk === "B1SOURCE")
    return !/rb1cor/.test(b) && /tb1tfl|tb1srge|tb1map|b1|fmap|sa2rage/.test(b);
  return true;
}

function bidsDownload(ses) {
  if (!ses._dlUrl) return;
  const a = document.createElement("a");
  a.href = ses._dlUrl;
  a.download = ses._dlName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  ses._downloaded = true;
}

async function bidsRunComplete(task) {
  const ses = bidsCurrent,
    run = pendingRun;
  if (!ses) return;
  const key = task === "denoise" ? "unic" : task === "b1only" ? "b1" : "t1";
  const o = outputs[key];
  if (o) {
    const fname = bidsOutName(ses, task);
    const gz = await writeNiftiGz(o.data, o.dims, o.affine);
    if (run !== pendingRun) return;
    if (ses._dlUrl) {
      try {
        URL.revokeObjectURL(ses._dlUrl);
      } catch (e) {
        /* */
      }
    }
    ses._dlUrl = URL.createObjectURL(
      new Blob([gz], { type: "application/gzip" })
    );
    ses._dlName = fname;
    ses._downloaded = false;
    if ($("#bidsAutoDl")?.checked) {
      bidsDownload(ses);
      log(`BIDS: ${entryLabel(ses)} → downloaded ${fname}`);
    } else
      log(
        `BIDS: ${entryLabel(
          ses
        )} done → ${fname}. Review it, then download it (⬇ on the row) before the next session.`
      );
  }
  ses._state = "done";
  updateBidsStatus(ses);
  updateBidsActions(ses);
  $("#viewerWrap").scrollIntoView({ behavior: "smooth", block: "start" });
}

function viewBidsResult(ses) {
  if (bidsCurrent !== ses || (!outputs.t1 && !outputs.unic)) {
    log("BIDS: result no longer in memory, Recalculate to view.");
    return;
  }
  setViewerVisible(true);
  showView($("#viewSel").value);
  $("#viewerWrap").scrollIntoView({ behavior: "smooth", block: "start" });
}

// Free the (idle) worker's WASM heap, the big ~GB allocation, between subjects.
function freeWorker() {
  if (worker && !running) {
    try {
      worker.terminate();
    } catch (e) {
      /* */
    }
    worker = null;
  }
}

// Save the output (if not already) and free ALL of this session's memory.
function downloadUnloadBids(ses) {
  const had = !!ses._dlUrl;
  bidsDownload(ses);
  if (ses._dlUrl) {
    if (had) deferRevoke(ses._dlUrl);
    ses._dlUrl = null;
  } // saved; free the blob after the download task grabs it
  clearOutputs();
  state.files = [];
  state.jsons = [];
  lastViews = null;
  revokeDownloadUrls();
  bidsShowPlaceholder();
  freeWorker();
  if (ses._el) ses._el.classList.remove("current");
  if (bidsCurrent === ses) bidsCurrent = null;
  ses._state = "unloaded";
  updateBidsStatus(ses);
  updateBidsActions(ses);
  log(`BIDS: ${entryLabel(ses)} saved and unloaded, memory freed.`);
}

// Calculate the next unprocessed runnable session (sequential batch, one click each).
function calculateNextBidsEntry() {
  if (!bidsIndex) {
    log("BIDS: no dataset loaded.");
    return;
  }
  if (running) {
    log("BIDS: a run is in progress, wait for it or Stop.");
    return;
  }
  const list = bidsIndex._flat;
  const start = bidsCurrent ? list.indexOf(bidsCurrent) + 1 : 0;
  for (let n = 0; n < list.length; n++) {
    const s = list[(start + n) % list.length];
    if (
      (s.runnable.t1 || s.runnable.b1only || s.runnable.denoise) &&
      s._state !== "done" &&
      s._state !== "unloaded"
    ) {
      if (s._el) {
        const d = s._el.closest("details");
        if (d) d.open = true;
      }
      calculateBidsEntry(s);
      return;
    }
  }
  log("BIDS: all runnable sessions are processed. 🎉");
}

refreshRunState();
log(
  "Ready. Drop files or DICOM folders, pick a task, and Compute. All image processing runs locally, your images never leave the tab."
);

async function setupExamples() {
  const response = await fetch(new URL("examples.json", document.baseURI));
  if (!response.ok) throw new Error("Could not load the example catalog.");
  const examples = await response.json();
  const selector = createExampleSelector({
    examples,
    onLoad: async (example, { fetchFiles, assertCurrent }) => {
      if (running)
        throw new Error("Stop processing before loading an example.");
      if (
        typeof pacsPanel !== "undefined" &&
        pacsPanel?.hasUnresolvedDelivery &&
        !confirm(
          "A PACS delivery is in progress or unresolved. Loading an example clears this PACS session and stops monitoring. Continue?"
        )
      )
        throw new Error("Cancelled example load to keep the active PACS delivery.");
      const files = await fetchFiles();
      assertCurrent();
      const records = await Promise.all(
        files.map(async (file) =>
          readImageRecord(file, await file.arrayBuffer())
        )
      );
      assertCurrent();
      if (running)
        throw new Error("Stop processing before loading an example.");
      if (
        typeof pacsPanel !== "undefined" &&
        pacsPanel?.hasUnresolvedDelivery &&
        !confirm(
          "A PACS delivery is in progress or unresolved. Loading an example clears this PACS session and stops monitoring. Continue?"
        )
      )
        throw new Error("Cancelled example load to keep the active PACS delivery.");
      setAppMode("single");
      clearOutputs();
      revokeDownloadUrls();
      $("#downloads").replaceChildren();
      state.files = records;
      state.jsons = [];
      state.userParams = new Map();
      if ($("#t1slope")) $("#t1slope").value = "0";
      if (typeof resetPacsSession === "function") resetPacsSession();
      for (const [prefix, parameters] of Object.entries(example.parameters)) {
        for (const [name, value] of Object.entries(parameters)) {
          $(`#${prefix}_${name}`).value = value;
        }
      }
      $("#paramSource").value = "manual";
      $("#paramSrcNote").textContent = "Published example acquisition settings";
      renderTable();
      refreshRunState();
      const previewTarget = selectInitialPreviewFile(state.files);
      if (previewTarget && typeof previewInput === "function") {
        await previewInput(previewTarget, false, { scroll: false });
      } else {
        setViewerVisible(false);
      }
    },
    onStatus: (message) => log(message),
  });
  $("#fileControl").before(selector);
  exampleSelector = selector;
}
void setupExamples().catch((error) => log(error.message));

const PACS_ROLE_TO_APP_ROLE = {
  uni: "UNI",
  inv2: "INV2",
  inv1: "INV1",
  sa2rage: "SA2RAGE",
  b1: "B1 map",
};

function setupPacsPanel() {
  const host = $("#pacsPanelHost");
  if (!host) return;
  let pacsProgressActive = false;
  pacsPanel = createPacsPanel({
    id: "mp2ragePacs",
    storageKey: "easy-mp2rage.pacs",
    roles: [
      { id: "uni", label: "UNI" },
      { id: "inv2", label: "INV2" },
      { id: "inv1", label: "INV1" },
      { id: "sa2rage", label: "SA2RAGE" },
      { id: "b1", label: "B1 map" },
    ],
    onLog: (message) => log(message),
    onStatus: (message) => {
      progressManager.setText(message);
    },
    onProgress: (fraction) => {
      if (fraction > 0 && fraction < 1) {
        if (!pacsProgressActive) {
          pacsProgressActive = true;
          $("#progress").hidden = false;
          progressManager.begin($("#statusText").textContent || "PACS transfer…", {
            cancellable: Boolean(pacsCancelFn),
          });
        }
        progressManager.setProgress(fraction);
      } else {
        const wasActive = pacsProgressActive || progressManager.isRunActive();
        pacsProgressActive = false;
        pacsCancelFn = null;
        if (wasActive) {
          progressManager.end($("#statusText").textContent || "", { success: fraction >= 1 });
        }
        $("#progress").hidden = true;
      }
    },
    onCancelHandler: (handler) => {
      pacsCancelFn = handler || null;
      if (pacsProgressActive) progressManager.setCancellable(Boolean(handler));
    },
    onBusyChange: () => {
      refreshRunState({ preserveStatus: true });
      refreshPacsSendButton();
    },
    onRetrieved: ({ sourceContext }) => {
      if (running) throw new Error("Stop processing before loading a PACS study.");
      setAppMode("single");
      clearOutputs();
      revokeDownloadUrls();
      $("#downloads").replaceChildren();
      setViewerVisible(false);
      state.files = [];
      state.jsons = [];
      state.userParams = new Map();
      applyPreset("7T");
      buildForm($("#b1Grid"), B1_SPEC, "b1");
      if ($("#t1slope")) $("#t1slope").value = "0";
      activePacsContext = sourceContext;

      for (const roleKey of Object.keys(sourceContext.roles)) {
        const series = sourceContext.roles[roleKey];
        const appRole = PACS_ROLE_TO_APP_ROLE[roleKey] || "(ignore)";
        state.files.push({
          name: `${series.seriesDescription || roleKey} [PACS:${roleKey}]`,
          dims: [...series.dims],
          affine: series.affine,
          data: series.data,
          role: appRole,
          flip: series.frames?.[0]?.flipAngle || 0,
          volts: series.referenceVoltage || 0,
          dicom: true,
          imageType: series.imageType,
          seriesDesc: series.seriesDescription,
          pacsRole: roleKey,
          pacsSeriesUid: series.seriesInstanceUid,
          pacsSourceContext: sourceContext,
          params: series.ascconvParams,
        });
        applyDicomParams(state.files.at(-1), "from PACS DICOM header");
      }
      fillB1Angle();
      renderTable();
      refreshRunState();
      refreshPacsSendButton();
      const previewTarget = selectInitialPreviewFile(state.files);
      if (previewTarget) previewInput(previewTarget, false, { scroll: false });
    },
    onDiscarded: () => {
      activePacsContext = null;
      lastT1Run = null;
      refreshPacsSendButton();
    },
    onCapabilityChange: ({ enabled }) => {
      if (!enabled) {
        activePacsContext = null;
        lastT1Run = null;
      }
      refreshPacsSendButton();
    },
  });
  host.append(pacsPanel);

  // Invalidate PACS export eligibility whenever scientific inputs, task,
  // sequence parameters, or output processing options change after a run.
  const controlsEl = $("#controls");
  if (controlsEl) {
    const onScientificControlEdit = (ev) => {
      const target = ev.target;
      if (!target || target.closest?.("#pacsSection") || target.closest?.("#outputSection")) return;
      invalidatePacsResult();
    };
    controlsEl.addEventListener("input", onScientificControlEdit);
    controlsEl.addEventListener("change", onScientificControlEdit);
  }

  const sendBtn = $("#sendPacsBtn");
  if (sendBtn) {
    sendBtn.addEventListener("click", async () => {
      if (!isPacsSendEligible()) {
        refreshPacsSendButton();
        return;
      }
      const { uni, mode, settings, contributingRoles } = lastT1Run;
      sendBtn.disabled = true;
      try {
        await pacsPanel.openSendReview({
          data: outputs.t1.data,
          dims: outputs.t1.dims,
          affine: outputs.t1.affine,
          sourceContext: uni.pacsSourceContext,
          spatialReferenceRole: uni.pacsRole || "uni",
          contributingRoles,
          method: {
            app: "easy-mp2rage",
            version: currentAppVersion(),
            mode,
            parameters: settings,
          },
          seriesDescription: "T1 map (ms) - Easy-MP2RAGE",
          rescaleType: "ms",
        });
      } catch (error) {
        log(`✖ PACS export failed: ${error.message}`);
        technicalLog.open();
      } finally {
        refreshPacsSendButton();
      }
    });
  }
}
setupPacsPanel();


async function runAutomated(task, { inputs, parameters, signal, progress }) {
  if (running) throw new Error('MP2RAGE is already processing images.');
  if (task === 't1') {
    if (Boolean(inputs.b1.length) === Boolean(inputs.sa2rage.length)) throw new Error('Supply exactly one B1 source: a measured B1 map or SA2RAGE.');
    if (parameters.mp2rage?.length !== MP_SPEC.length) throw new Error('Supply all nine MP2RAGE acquisition parameters in the declared order.');
    const mpErr = validateMp2rageParams(parameters.mp2rage);
    if (mpErr) throw new Error(mpErr);
    if (inputs.sa2rage.length) {
      if (parameters.sa2rage?.length !== SA_SPEC.length) throw new Error('Supply all nine SA2RAGE acquisition parameters.');
      const saErr = validateSa2rageParams(parameters.sa2rage);
      if (saErr) throw new Error(saErr);
    }
    if (inputs.b1.length && !parameters.b1Type) throw new Error('Declare the measured B1 map units.');
  }
  const cancel = () => stopProcessing();
  signal.addEventListener('abort', cancel, { once: true });
  automationProgress = progress;
  const prevSlope = $("#t1slope")?.value ?? "0";
  try {
    setAppMode('single');
    clearOutputs();
    revokeDownloadUrls();
    $('#downloads').replaceChildren();
    state.files = [];
    state.jsons = [];
    if ($('#t1slope')) $('#t1slope').value = '0';
    const roles = { uni: 'UNI', inv1: 'INV1', inv2: 'INV2', b1: 'B1 map', sa2rage: 'SA2RAGE' };
    for (const [role, files] of Object.entries(inputs)) {
      for (const file of files) {
        signal.throwIfAborted();
        const record = await readImageRecord(file, await file.arrayBuffer());
        record.role = roles[role];
        state.files.push(record);
      }
    }
    signal.throwIfAborted();
    $('#taskSel').value = task;
    if (task === 'denoise') $('#reg').value = String(parameters.regularization);
    else {
      MP_SPEC.forEach(([key], index) => { $(`#mp_${key}`).value = String(parameters.mp2rage[index]); });
      if (inputs.sa2rage.length) SA_SPEC.forEach(([key], index) => { $(`#sa_${key}`).value = String(parameters.sa2rage[index]); });
      else {
        $('#b1_type').value = parameters.b1Type;
        $('#b1_refangle').value = String(parameters.referenceAngle);
      }
      state.b1Scale = parameters.b1Scale;
      $('#t1slope').value = String(parameters.t1B1Slope);
      $('#extendFov').checked = parameters.extendFov;
      $('#fallbackUncorr').checked = parameters.fallbackUncorrected;
    }
    $('#paramSource').value = 'manual';
    $('#paramSrcNote').textContent = 'Supplied acquisition parameters';
    renderTable();
    refreshRunState();
    const artifacts = await runSelectedTask();
    signal.throwIfAborted();
    const measurements = {};
    for (const [key, output] of Object.entries(outputs)) {
      if (key === 'uni' || key === '__preview') continue;
      const stats = volStats(output.data);
      measurements[key] = { dimensions: output.dims, unit: ['t1', 't1u'].includes(key) ? 'ms' : key === 'b1' ? 'relative' : 'arbitrary', minimum: stats.min, maximum: stats.max, median: stats.med, nonzeroVoxels: stats.nz };
    }
    return { artifacts, measurements, provenance: { executionProvider: 'wasm', task, acquisition: parameters } };
  } finally {
    signal.removeEventListener('abort', cancel);
    automationProgress = null;
    state.b1Scale = undefined;
    if ($('#t1slope')) $('#t1slope').value = prevSlope;
  }
}

registerAppAutomation({
  app: 'easy-mp2rage',
  contractUrl: 'automation.json',
  convertDicom: createDicomConverter({ moduleUrl: new URL('dcm2niix/index.jpeg.js', document.baseURI).href }),
  operations: {
    correct: context => runAutomated('t1', context),
    denoise: context => runAutomated('denoise', context),
  },
});
