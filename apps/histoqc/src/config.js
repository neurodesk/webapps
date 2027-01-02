// App identity, QC presets, and parameter parsing/validation for HistoQC.
import packageJson from "../package.json" with { type: "json" };
import { DEFAULT_CONFIG } from "./core/pipeline.js";
import { STAIN_MATRICES } from "./core/color.js";

export const APP = Object.freeze({
  id: "histoqc",
  title: "HistoQC",
  subtitle: "Digital pathology quality control & artifact detection",
  version: packageJson.version,
});

export const WORK_SIZES = Object.freeze([512, 1024, 2048, 4096]);

export const PRESETS = Object.freeze({
  standard: {
    label: "H&E standard (balanced)",
    description: "Balanced HistoQC pipeline at up to 2048 px working size for H&E slides and whole-mount sections.",
    params: {
      tissueMethod: "threshold",
      brightThreshold: 0.9,
      brightLowerStd: 10,
      detectDark: true,
      darkThreshold: 0.15,
      detectPen: true,
      detectFolds: true,
      detectBlur: true,
      blurRadius: 7,
      blurThreshold: 0.015,
      detectSmoothness: false,
      removeFatlike: false,
      spurDiskRadius: 5,
      finalAreaThreshold: 1000,
      stainMatrix: "hed_from_rgb",
      maxDim: 2048,
    },
  },
  clinical: {
    label: "Strict WSI (adapted clinical)",
    description: "Adapted browser preset inspired by HistoQC clinical modules (enables coverslip smoothness, fat-like removal, blur σ=15 / 0.05, and 10,000 px² min area; differs from HistoQC's 2.5× config_clinical.ini σ=100 / 0.15 and omits its ML coverslip classifier). Suited to high-resolution biopsy/resection WSIs; may over-filter smooth low-magnification whole mounts.",
    params: {
      tissueMethod: "threshold",
      brightThreshold: 0.9,
      brightLowerStd: 10,
      detectDark: true,
      darkThreshold: 0.15,
      detectPen: true,
      detectFolds: true,
      detectBlur: true,
      blurRadius: 15,
      blurThreshold: 0.05,
      detectSmoothness: true,
      removeFatlike: true,
      spurDiskRadius: 5,
      finalAreaThreshold: 10000,
      stainMatrix: "hed_from_rgb",
      maxDim: 2048,
    },
  },
  otsu: {
    label: "Adaptive Otsu foreground",
    description: "Uses global Otsu luminance thresholding instead of fixed white-background cutoffs.",
    params: {
      tissueMethod: "otsu",
      brightThreshold: 0.9,
      brightLowerStd: 10,
      detectDark: true,
      darkThreshold: 0.15,
      detectPen: true,
      detectFolds: true,
      detectBlur: true,
      blurRadius: 7,
      blurThreshold: 0.015,
      detectSmoothness: false,
      removeFatlike: false,
      spurDiskRadius: 5,
      finalAreaThreshold: 1000,
      stainMatrix: "hed_from_rgb",
      maxDim: 2048,
    },
  },
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

function parseNumber(raw, field, min, max, label) {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    throw new SettingsError(field, `${label} is required (${min}–${max}).`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new SettingsError(field, `${label} must be between ${min} and ${max}.`);
  }
  return num;
}

export function validateSettings(input = {}) {
  const raw = { ...DEFAULT_CONFIG, maxDim: 2048, ...input };
  const tissueMethod = raw.tissueMethod === "otsu" ? "otsu" : "threshold";
  const stainMatrix = Object.hasOwn(STAIN_MATRICES, raw.stainMatrix)
    ? raw.stainMatrix
    : "hed_from_rgb";

  const maxDim = Math.round(parseNumber(raw.maxDim, "maxDim", 256, 4096, "Working resolution"));

  return {
    tissueMethod,
    brightThreshold: parseNumber(raw.brightThreshold, "brightThreshold", 0.5, 1.0, "Bright threshold"),
    brightLowerStd: parseNumber(raw.brightLowerStd, "brightLowerStd", 0, 50, "Min RGB std"),
    detectDark: Boolean(raw.detectDark),
    darkThreshold: parseNumber(raw.darkThreshold, "darkThreshold", 0.01, 0.5, "Dark threshold"),
    detectPen: Boolean(raw.detectPen),
    penMinArea: parseNumber(raw.penMinArea, "penMinArea", 1, 50000, "Pen min area"),
    penDilateSize: Math.round(parseNumber(raw.penDilateSize, "penDilateSize", 0, 15, "Pen dilation")),
    detectFolds: Boolean(raw.detectFolds),
    foldMaxLuminance: parseNumber(raw.foldMaxLuminance, "foldMaxLuminance", 0.1, 0.7, "Fold max luminance"),
    foldMinSaturation: parseNumber(raw.foldMinSaturation, "foldMinSaturation", 0.1, 0.9, "Fold min saturation"),
    foldMinArea: parseNumber(raw.foldMinArea, "foldMinArea", 1, 50000, "Fold min area"),
    detectSmoothness: Boolean(raw.detectSmoothness),
    smoothThreshold: parseNumber(raw.smoothThreshold, "smoothThreshold", 0.001, 0.1, "Smooth threshold"),
    smoothKernelSize: Math.round(parseNumber(raw.smoothKernelSize, "smoothKernelSize", 3, 25, "Smooth kernel")),
    smoothMinObjectSize: Math.round(parseNumber(raw.smoothMinObjectSize, "smoothMinObjectSize", 10, 50000, "Smooth min area")),
    removeFatlike: Boolean(raw.removeFatlike),
    fatCellSize: Math.round(parseNumber(raw.fatCellSize, "fatCellSize", 8, 5000, "Fat cell size")),
    fatKernelSize: Math.round(parseNumber(raw.fatKernelSize, "fatKernelSize", 3, 25, "Fat kernel")),
    fatMaxKeepSize: Math.round(parseNumber(raw.fatMaxKeepSize, "fatMaxKeepSize", 50, 50000, "Fat max keep size")),
    fillHolesMinSize: Math.round(parseNumber(raw.fillHolesMinSize, "fillHolesMinSize", 0, 50000, "Fill holes size")),
    removeSmallMinSize: Math.round(parseNumber(raw.removeSmallMinSize, "removeSmallMinSize", 0, 50000, "Remove specks size")),
    detectBlur: Boolean(raw.detectBlur),
    blurRadius: Math.round(parseNumber(raw.blurRadius, "blurRadius", 1, 50, "Blur sigma")),
    blurThreshold: parseNumber(raw.blurThreshold, "blurThreshold", 0.001, 0.5, "Blur threshold"),
    spurDiskRadius: Math.round(parseNumber(raw.spurDiskRadius, "spurDiskRadius", 0, 25, "Spur disk radius")),
    finalAreaThreshold: Math.round(parseNumber(raw.finalAreaThreshold, "finalAreaThreshold", 0, 100000, "Min tissue area")),
    stainMatrix,
    limitMetricsToMask: Boolean(raw.limitMetricsToMask),
    maxDim,
  };
}

export function readSettings(doc) {
  const byId = (id) => doc.getElementById(id);
  return validateSettings({
    tissueMethod: byId("tissueMethod")?.value ?? "threshold",
    brightThreshold: byId("brightThreshold")?.value,
    brightLowerStd: byId("brightLowerStd")?.value,
    detectDark: byId("detectDark")?.checked ?? true,
    darkThreshold: byId("darkThreshold")?.value,
    detectPen: byId("detectPen")?.checked ?? true,
    detectFolds: byId("detectFolds")?.checked ?? true,
    detectBlur: byId("detectBlur")?.checked ?? true,
    blurRadius: byId("blurRadius")?.value,
    blurThreshold: byId("blurThreshold")?.value,
    detectSmoothness: byId("detectSmoothness")?.checked ?? false,
    removeFatlike: byId("removeFatlike")?.checked ?? false,
    spurDiskRadius: byId("spurDiskRadius")?.value,
    finalAreaThreshold: byId("finalAreaThreshold")?.value,
    stainMatrix: byId("stainMatrix")?.value ?? "hed_from_rgb",
    maxDim: byId("maxDim")?.value ?? 2048,
  });
}

export function applySettingsToForm(doc, params) {
  const setVal = (id, val) => {
    const el = doc.getElementById(id);
    if (!el || val === undefined) return;
    const str = String(val);
    if (el.tagName === "SELECT" && !Array.from(el.options).some((opt) => opt.value === str)) {
      const opt = doc.createElement("option");
      opt.value = str;
      opt.textContent = `${str} px (custom)`;
      el.append(opt);
    }
    el.value = str;
  };
  const setChk = (id, val) => {
    const el = doc.getElementById(id);
    if (el && val !== undefined) el.checked = Boolean(val);
  };
  setVal("tissueMethod", params.tissueMethod);
  setVal("brightThreshold", params.brightThreshold);
  setVal("brightLowerStd", params.brightLowerStd);
  setChk("detectDark", params.detectDark);
  setVal("darkThreshold", params.darkThreshold);
  setChk("detectPen", params.detectPen);
  setChk("detectFolds", params.detectFolds);
  setChk("detectBlur", params.detectBlur);
  setVal("blurRadius", params.blurRadius);
  setVal("blurThreshold", params.blurThreshold);
  setChk("detectSmoothness", params.detectSmoothness);
  setChk("removeFatlike", params.removeFatlike);
  setVal("spurDiskRadius", params.spurDiskRadius);
  setVal("finalAreaThreshold", params.finalAreaThreshold);
  setVal("stainMatrix", params.stainMatrix);
  setVal("maxDim", params.maxDim);
}
