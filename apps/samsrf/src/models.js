// SamSrf analyses and model presets. A model is the JSON object SamSrf reads
// (Models/Json/*.json); presets reproduce the three example JSON files and the
// standard models at commit 41ed1e96 (horizontal tuning follows the GUI .mod).
import { arithmeticReference, exportConvention } from "@neurodesk/samsrf";
import { isFitHrf, isSubjectHrf, isVertexHrf, subjectHrfName } from "@neurodesk/samsrf/inputs";
import { safeVertexHrfModelName } from "./seeds.js";

/** @typedef {'prf' | 'rc' | 'cf'} Analysis */

export const ANALYSES = Object.freeze({
  prf: { label: "pRF forward model", runLabel: "Fit pRF model", outcome: "pRF maps ready" },
  rc: { label: "Reverse-correlation pRF", runLabel: "Run reverse correlation", outcome: "Reverse-correlation maps ready" },
  cf: { label: "Connective fields", runLabel: "Map connective fields", outcome: "Connective field maps ready" },
});

/** Hrf values SamSrf accepts. JSON has no Infinity, so concurrent fitting travels as the string "Inf". */
export const HRF_OPTIONS = Object.freeze([
  { value: "0", label: "SPM canonical", model: 0 },
  { value: "[]", label: "de Haas canonical", model: [] },
  { value: "1", label: "None", model: 1 },
  { value: "Inf", label: "Fitted with the pRF", model: "Inf" },
  { value: "vertex", label: "Vertex-wise HRF maps", model: "vertex_hrf" },
]);

export function hrfValue(hrf) {
  if (isFitHrf(hrf)) return "Inf";
  if (isSubjectHrf(hrf)) return "subject";
  if (isVertexHrf(hrf)) return "vertex";
  if (Array.isArray(hrf)) {
    if (hrf.length === 0) return "[]";
    if (hrf.length === 1 && (hrf[0] === 0 || hrf[0] === 1)) return String(hrf[0]);
    return "custom";
  }
  return HRF_OPTIONS.some(option => option.value === String(hrf)) ? String(hrf) : "custom";
}

export function hrfModel(value) {
  const option = HRF_OPTIONS.find((candidate) => candidate.value === value);
  if (!option) throw new Error(`Unknown HRF setting ${value}.`);
  return structuredClone(option.model);
}

// MATLAB's a:step:b.
function colon(start, step, end) {
  const count = Math.floor((end - start) / step + 1e-9) + 1;
  return Array.from({ length: count }, (_, index) => round(start + index * step));
}

// MATLAB's 2.^(a:step:b) * scale.
function powers(start, step, end, scale) {
  return colon(start, step, end).map((exponent) => round(2 ** exponent * scale));
}

function round(value) {
  return Number(value.toPrecision(12));
}

function forward({ name, prf, params, scaled, positive, polar = true, grid, hookeJeeves, hrf = 0, fixedScalingFactor, extra = null }) {
  return {
    analysis: "prf",
    hookeJeeves,
    fixedScalingFactor,
    build: ({ scalingFactor, tr }) => {
      scalingFactor = fixedScalingFactor ?? scalingFactor;
      const model = {
        Name: name,
        Prf_Function: prf,
        ...(extra ? structuredClone(extra) : {}),
        Param_Names: params,
        Scaled_Param: scaled,
        Only_Positive: positive,
        Scaling_Factor: scalingFactor,
        TR: tr,
        Hrf: structuredClone(hrf),
        Aperture_File: "",
        Polar_Search_Space: polar,
      };
      grid(scalingFactor).forEach((values, index) => {
        model[`Param${index + 1}`] = values;
      });
      return model;
    },
  };
}

const PRESET_LIST = [
  ["gaussian", "2D Gaussian", forward({
    name: "pRF_Gaussian",
    prf: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    params: ["x0", "y0", "Sigma"],
    scaled: [1, 1, 1],
    positive: [0, 0, 1],
    hookeJeeves: [0.01, 0.01, 0.01],
    grid: (sf) => [colon(0, 10, 350), powers(-5, 0.2, 0.6, sf), powers(-5.6, 0.2, 1, sf)],
  })],
  ["example-gaussian", "2D Gaussian (SamSrf example, linear grid)", forward({
    name: "pRF_Gaussian",
    prf: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    params: ["x0", "y0", "Sigma"],
    scaled: [1, 1, 1],
    positive: [0, 0, 1],
    hookeJeeves: [0.01, 0.01, 0.01],
    grid: () => [colon(0, 10, 350), colon(0.5, 0.5, 15), colon(0.5, 0.5, 12)],
  })],
  ["dog", "Difference of Gaussians", forward({
    name: "pRF_DoG",
    prf: "@(P,ApWidth)prf_dog_rf(P(1),P(2),P(3),P(4),P(5),ApWidth)",
    params: ["x0", "y0", "Centre", "Surround", "Delta"],
    scaled: [1, 1, 1, 1, 0],
    positive: [0, 0, 1, 1, 1],
    hookeJeeves: [0.01, 0.01, 0.01, 0.01, 0.02],
    grid: (sf) => [colon(0, 15, 345), powers(-5, 0.4, 0.6, sf), powers(-5, 1, 1, sf), powers(-3, 1, 2, sf), colon(0, 0.5, 1)],
  })],
  ["oriented", "Oriented 2D multivariate", forward({
    name: "pRF_Multivariate",
    prf: "@(P,ApWidth)prf_multivariate_rf(P(1),P(2),P(3),P(4),atan2(P(2),P(1))/pi*180+P(5),ApWidth)",
    params: ["x0", "y0", "Sigma1", "Sigma2", "Theta"],
    scaled: [1, 1, 1, 1, 0],
    positive: [0, 0, 1, 1, 0],
    grid: (sf) => [colon(0, 10, 350), powers(-5, 0.2, 0.6, sf), powers(-5, 1, 1, sf), powers(-5, 1, 1, sf), colon(-90, 15, 90)],
  })],
  ["radial", "Radial 2D multivariate", forward({
    name: "pRF_Radial",
    prf: "@(P,ApWidth)prf_multivariate_rf(P(1),P(2),P(3),P(4),atan2(P(2),P(1))/pi*180,ApWidth)",
    params: ["x0", "y0", "Sigma1", "Sigma2"],
    scaled: [1, 1, 1, 1],
    positive: [0, 0, 1, 1],
    hookeJeeves: [0.01, 0.01, 0.01, 0.01],
    grid: (sf) => [colon(0, 10, 350), powers(-5, 0.2, 0.6, sf), powers(-5, 1, 1, sf), powers(-5, 1, 1, sf)],
  })],
  ["sumnorm", "Summed normalisation", forward({
    name: "pRF_SumNorm",
    prf: "@(P,ApWidth)prf_sumnorm_rf(P(1),P(2),P(3),P(4),ApWidth)",
    params: ["x0", "y0", "Sigma", "Kappa"],
    scaled: [1, 1, 1, 0],
    positive: [0, 0, 1, 0],
    hrf: "Inf",
    grid: (sf) => [colon(0, 15, 345), powers(-5, 0.5, 1, sf), powers(-5.5, 0.5, 1, sf), colon(-10, 1, 10)],
  })],
  ["divnorm", "Divisive normalisation", forward({
    name: "pRF_DivNorm",
    prf: "@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)",
    extra: { Divisive_Normalisation: true },
    params: ["x0", "y0", "Centre", "Surround", "Delta", "NormConst"],
    scaled: [1, 1, 1, 1, 0, 0],
    positive: [0, 0, 1, 1, 0, 1],
    hookeJeeves: [0.01, 0.01, 0.01, 0.01, 0.02, 10],
    grid: (sf) => [
      colon(0, 15, 345),
      powers(-5, 0.6, 0.4, sf),
      powers(-4, 1, 0, sf),
      powers(-2, 1, 1, sf),
      [0, 0.5],
      [10, 100, 1000],
    ],
  })],
  ["tuning-circular", "Circular tuning curve", forward({
    fixedScalingFactor: 1,
    name: "pTC_cir",
    prf: "@(P,ApWidth)prf_gaussian_rf(cosd(P(1))/2,sind(P(1))/2,P(2),ApWidth)",
    params: ["Mu", "Sigma"],
    scaled: [0, 0],
    positive: [0, 1],
    polar: false,
    hookeJeeves: [5, 0.01],
    // Its stimulus space is fixed: the grid ignores the scaling factor, as in SamSrf.
    grid: () => [colon(-179, 1, 180), powers(-5.6, 0.1, 0, 1)],
  })],
  ["tuning-horizontal", "Horizontal tuning curve", forward({
    name: "pTC_hor",
    prf: "@(P,ApWidth)prf_gaussian_rf(P(1),0,P(2),ApWidth)",
    params: ["Mu", "Sigma"],
    scaled: [0, 1],
    positive: [0, 1],
    polar: false,
    hookeJeeves: [0.01, 0.01],
    grid: (sf) => [colon(-1.05, 0.05, 1.05), powers(-5.6, 0.1, 1, sf)],
  })],
  ["tuning-vertical", "Vertical tuning curve", forward({
    name: "pTC_ver",
    prf: "@(P,ApWidth)prf_gaussian_rf(0,P(1),P(2),ApWidth)",
    params: ["Mu", "Sigma"],
    scaled: [1, 1],
    positive: [0, 1],
    polar: false,
    hookeJeeves: [0.01, 0.01],
    grid: (sf) => [colon(-1.05, 0.05, 1.05).map((mu) => round(mu * sf)), powers(-5.6, 0.1, 1, sf)],
  })],
  ["example-revcor", "Reverse correlation (SamSrf example)", {
    analysis: "rc",
    build: ({ scalingFactor, tr }) => ({ Name: "pRF", Scaling_Factor: scalingFactor, TR: tr, Hrf: 0, Aperture_File: "" }),
  }],
  ["revcor-fit", "Reverse correlation with 2D Gaussian fit", {
    analysis: "rc",
    build: ({ scalingFactor, tr }) => ({
      Name: "pRF",
      Scaling_Factor: scalingFactor,
      TR: tr,
      Hrf: 0,
      Aperture_File: "",
      Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
      Param_Names: ["x0", "y0", "Sigma"],
      Scaled_Param: [1, 1, 1],
      SeedPar_Function: "@(V)[V(2:3);V(4)/(2*sqrt(2*log(2)))]",
      R2_Threshold: 0.1,
    }),
  }],
  ["example-cf", "Reverse-correlation connective fields (SamSrf example)", {
    analysis: "cf",
    build: () => ({ Name: "CF_Rcp", SeedRoi: "", Template: "" }),
  }],
];

export const PRESETS = Object.freeze(Object.fromEntries(
  PRESET_LIST.map(([id, label, preset]) => [id, Object.freeze({ id, label, ...preset })]),
));

/** @param {Analysis} analysis */
export function presetsFor(analysis) {
  return Object.values(PRESETS).filter((preset) => preset.analysis === analysis);
}

export const DEFAULT_SETTINGS = Object.freeze({ scalingFactor: 9.5, tr: 1 });

/**
 * A fresh model for a preset. Settings are the controls that change the search
 * grid itself; everything else is edited on the returned object.
 */
export function buildModel(presetId, settings = DEFAULT_SETTINGS) {
  const preset = PRESETS[presetId];
  if (!preset) throw new Error(`Unknown model preset ${presetId}.`);
  const model = preset.build({ ...DEFAULT_SETTINGS, ...settings });
  if (settings.dataPrecision === "single") model.Data_Precision = "single";
  if (preset.analysis === "prf" && settings.cssConvention === "samsrf") model.Css_Convention = "samsrf";
  if (arithmeticReference(settings.arithmeticReference) !== "current") model.Arithmetic_Reference = settings.arithmeticReference;
  const convention = exportConvention(settings.exportConvention);
  return convention === "samsrf-10.4" ? model : { ...model, Export_Convention: convention };
}

/** Imported or edited JSON owns its grids; only active presets regenerate theirs. */
export function changeScalingFactor(model, scalingFactor, presetId = null) {
  if (!presetId) return { ...model, Scaling_Factor: scalingFactor };
  const preset = buildModel(presetId, { scalingFactor, tr: model.TR });
  const grids = Object.entries(preset).filter(([key]) => /^Param\d+$/.test(key));
  return { ...model, Scaling_Factor: preset.Scaling_Factor, ...Object.fromEntries(grids) };
}

// Oriented and summed-normalisation models list fewer Hooke-Jeeves steps than parameters in
// SamSrf's Models/*.m, which SamSrf rejects; they fall back to 0.01 per parameter here.

export const FINE_FIT_OPTIMIZERS = Object.freeze(["nelder-mead", "hooke-jeeves", "bobyqa", "bounded-lm"]);

/** Matches Rust `as_number`: finite number, boolean (0/1), or 1-element array thereof; else `null`. */
function parseMatlabNumber(value) {
  if (Array.isArray(value) && value.length === 1) return parseMatlabNumber(value[0]);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

/** Matches Rust `as_flag`: returns boolean for valid flag values, or `null` for invalid types (null/string/etc.). */
function parseMatlabFlag(value) {
  const num = parseMatlabNumber(value);
  return num === null ? null : num !== 0;
}

/** Matches Rust `flag_or(..., false)` for UI display and guards. */
export function isFlagEnabled(value) {
  return parseMatlabFlag(value) === true;
}

/** The forward-model fine-fit algorithm: explicit Fine_Fit_Optimizer, else Hooke-Jeeves when step sizes are set. */
export function fineFit(model) {
  if (typeof model?.Fine_Fit_Optimizer === "string") {
    const trimmed = model.Fine_Fit_Optimizer.trim();
    if (FINE_FIT_OPTIMIZERS.includes(trimmed)) return trimmed;
  }
  if (Array.isArray(model?.Hooke_Jeeves_Steps) || parseMatlabNumber(model?.Hooke_Jeeves_Steps) !== null) {
    return "hooke-jeeves";
  }
  return "nelder-mead";
}

export function setFineFit(model, algorithm, preset) {
  const next = { ...model };
  if (algorithm === "hooke-jeeves") {
    delete next.Fine_Fit_Optimizer;
    delete next.Nelder_Mead_Tolerance;
    const hasSteps = (Array.isArray(next.Hooke_Jeeves_Steps) && next.Hooke_Jeeves_Steps.length > 0)
      || (typeof next.Hooke_Jeeves_Steps === "number" && Number.isFinite(next.Hooke_Jeeves_Steps));
    if (!hasSteps) {
      next.Hooke_Jeeves_Steps = preset?.hookeJeeves ?? new Array(model.Param_Names?.length ?? 0).fill(0.01);
    }
  } else if (algorithm === "bobyqa" || algorithm === "bounded-lm") {
    next.Fine_Fit_Optimizer = algorithm;
    delete next.Hooke_Jeeves_Steps;
    delete next.Nelder_Mead_Tolerance;
  } else {
    delete next.Fine_Fit_Optimizer;
    delete next.Hooke_Jeeves_Steps;
  }
  return next;
}

/**
 * Keeps Hooke_Jeeves_Steps valid when HRF or CSS changes alter the extra fine-fit dimensions
 * (e.g. switching Hrf off "Inf" after specifying an explicit full-length step vector, while
 * retaining the CSS Exponent step when only the five HRF dimensions are removed).
 */
export function reconcileHookeJeevesSteps(model) {
  if (!Array.isArray(model?.Hooke_Jeeves_Steps) || !Array.isArray(model?.Param_Names)) return model;
  const baseLen = model.Param_Names.length;
  const hasCss = isFlagEnabled(model.Compressive_Nonlinearity);
  const hasHrf = isFitHrf(model.Hrf);
  const extraLen = (hasCss ? 1 : 0) + (hasHrf ? 5 : 0);
  const fullLen = baseLen + extraLen;
  const len = model.Hooke_Jeeves_Steps.length;
  if (len === baseLen || (extraLen > 0 && len === fullLen)) {
    return model;
  }
  if (hasCss && !hasHrf && len === baseLen + 6) {
    return { ...model, Hooke_Jeeves_Steps: model.Hooke_Jeeves_Steps.slice(0, baseLen + 1) };
  }
  if (len > baseLen) {
    return { ...model, Hooke_Jeeves_Steps: model.Hooke_Jeeves_Steps.slice(0, baseLen) };
  }
  return model;
}

/**
 * Applies an automation `hrfOverride` to a parsed model JSON object before `parseModel`:
 * accepts models that are already valid under the override (e.g. `Hrf: 0` with 8 HJ steps + `hrf: "Inf"`),
 * reconciles `Hooke_Jeeves_Steps` when a previously valid model changes HRF dimensionality
 * (e.g. CSS 4-step `Hrf: 0` -> `hrf: "Inf"`, or 9-step `Hrf: "Inf"` -> `hrf: "0"` preserving CSS step),
 * and never masks an invalid model whose step count was invalid both before and after the override.
 */
export function applyModelHrfOverride(rawText, rawObject, analysis, hrfOverride) {
  if (hrfOverride === undefined || !rawObject || typeof rawObject !== "object" || Array.isArray(rawObject)) {
    return rawText;
  }
  const overridden = { ...rawObject, Hrf: hrfOverride };
  const overriddenText = JSON.stringify(overridden);
  try {
    parseModel(overriddenText, analysis);
    return overriddenText;
  } catch {
    let originalValid = false;
    try {
      parseModel(rawText, analysis);
      originalValid = true;
    } catch {
      originalValid = false;
    }
    return originalValid ? JSON.stringify(reconcileHookeJeevesSteps(overridden)) : overriddenText;
  }
}

/**
 * Returns the refusal message when a fine-fit optimizer is unsupported for this analysis/model,
 * or `null` when supported.
 */
export function fineFitUnsupportedReason(model, analysis, algorithm = fineFit(model)) {
  if (analysis !== "prf" && (algorithm === "bobyqa" || algorithm === "bounded-lm")) {
    return `Fine_Fit_Optimizer '${algorithm}' is only supported for forward pRF fits.`;
  }
  if (analysis === "prf" && isFlagEnabled(model?.Compressive_Nonlinearity) && model?.Css_Convention === "samsrf" && (algorithm === "bobyqa" || algorithm === "bounded-lm")) {
    return `Fine_Fit_Optimizer '${algorithm}' does not support Css_Convention='samsrf' (complex CSS); use 'nonnegative' CSS or Nelder-Mead/Hooke-Jeeves.`;
  }
  return null;
}

/** Name the input files in the model the way SamSrf's JSON does (file stems, no extension). */
export function withInputNames(model, analysis, { apertures, seed, template, subjectHrf, vertexHrf }) {
  const next = { ...model };
  const stem = (file) => file?.name.replace(/\.(nii\.gz|nii|mat|gif|gii|label)$/i, "") ?? "";
  if (analysis === "cf") {
    next.SeedRoi = stem(seed);
    next.Template = stem(template);
  } else {
    next.Aperture_File = stem(apertures);
    if (subjectHrf && isSubjectHrf(next.Hrf)) next.Hrf = subjectHrfName(subjectHrf.name);
    else if (vertexHrf && isVertexHrf(next.Hrf)) next.Hrf = safeVertexHrfModelName(vertexHrf.label);
  }
  return next;
}

/**
 * Returns the exact refusal message when `Data_Precision: "single"` is unsupported for this
 * analysis and model, or `null` when single precision is supported.
 */
export function singleUnsupportedReason(model, analysis) {
  if (analysis === "cf" && Number(model?.Fit_pRF) === 1) {
    return "Single precision connective fields support Fit_pRF 0 or -1; Gaussian fits need double precision.";
  }
  return null;
}

/**
 * Patches fit-precision and CSS settings on an existing model to match stock MATLAB SamSrf
 * without resetting search grids, HRF, fine-fit optimizer, thresholds, arithmetic reference,
 * or export convention.
 */
export function applyMatlabFitSettings(model, analysis, { volumetric = false } = {}) {
  const refusal = singleUnsupportedReason(model, analysis);
  if (refusal) return { model, changed: false, notes: [], error: refusal };
  const hasCss = isFlagEnabled(model.Compressive_Nonlinearity);
  if (analysis === "prf" && hasCss) {
    const activeFineFit = fineFit(model);
    if (activeFineFit === "bobyqa" || activeFineFit === "bounded-lm") {
      return {
        model,
        changed: false,
        notes: [],
        error: `MATLAB complex CSS (Css_Convention='samsrf') is incompatible with Fine_Fit_Optimizer '${activeFineFit}'; switch Fine fit to Nelder-Mead or Hooke-Jeeves first.`,
      };
    }
  }
  const next = { ...model };
  const notes = [];
  let changed = false;
  if (next.Data_Precision !== "single") {
    next.Data_Precision = "single";
    changed = true;
  }
  notes.push("Data_Precision=single");
  if (volumetric) {
    notes.push("volumetric NIfTI preprocessing stays double");
  }
  if (analysis === "prf" && hasCss) {
    if (next.Css_Convention !== "samsrf") {
      next.Css_Convention = "samsrf";
      changed = true;
    }
    notes.push("Css_Convention=samsrf");
  }
  if (analysis === "prf" && fineFit(next) === "hooke-jeeves" && (hasCss || isFitHrf(next.Hrf))) {
    notes.push("Hooke-Jeeves with CSS/fitted HRF is a web extension");
  }
  if (analysis === "prf" && isFlagEnabled(next.Divisive_Normalisation)) {
    notes.push("divisive normalisation has no MATLAB reference");
  }
  return { model: changed ? next : model, changed, notes, error: null };
}

/** Parse the advanced JSON view. Throws a message a person can act on. */
export function parseModel(text, analysis) {
  let model;
  try {
    model = JSON.parse(text);
  } catch (error) {
    throw new Error(`The model JSON is not valid: ${error.message}`);
  }
  if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("The model JSON must be an object.");
  if (typeof model.Name !== "string" || !model.Name) throw new Error("The model needs a Name.");
  if (/[\\/\0]/.test(model.Name) || model.Name.startsWith(".")) throw new Error("Model Name must not start with a dot or contain path separators.");
  exportConvention(model.Export_Convention);
  arithmeticReference(model.Arithmetic_Reference);
  if (model.Data_Precision !== undefined && !["single", "double"].includes(model.Data_Precision)) throw new Error("Data_Precision must be single or double.");
  if (model.Css_Convention !== undefined && !["nonnegative", "samsrf"].includes(model.Css_Convention)) throw new Error("Css_Convention must be nonnegative or samsrf.");
  let explicitOptimizer = null;
  if (Object.hasOwn(model, "Fine_Fit_Optimizer")) {
    if (typeof model.Fine_Fit_Optimizer !== "string" || !FINE_FIT_OPTIMIZERS.includes(model.Fine_Fit_Optimizer.trim())) {
      throw new Error("Fine_Fit_Optimizer must be 'nelder-mead', 'hooke-jeeves', 'bobyqa' or 'bounded-lm'.");
    }
    explicitOptimizer = model.Fine_Fit_Optimizer.trim();
    const optimizerRefusal = fineFitUnsupportedReason(model, analysis, explicitOptimizer);
    if (optimizerRefusal) throw new Error(optimizerRefusal);
  }
  if (model.Data_Precision === "single") {
    const refusal = singleUnsupportedReason(model, analysis);
    if (refusal) throw new Error(refusal);
  }
  if (analysis === "prf") {
    for (const key of ["Prf_Function", "Param_Names", "Scaled_Param", "Only_Positive", "Scaling_Factor", "TR", "Hrf"]) {
      if (!(key in model)) throw new Error(`A forward-model pRF model needs ${key}.`);
    }
    if (!Array.isArray(model.Param_Names)) throw new Error("Param_Names must be an array.");
    model.Param_Names.forEach((_, index) => {
      if (!Array.isArray(model[`Param${index + 1}`])) throw new Error(`The model needs a Param${index + 1} search grid.`);
    });
    if (Object.hasOwn(model, "Compressive_Nonlinearity") && parseMatlabFlag(model.Compressive_Nonlinearity) === null) {
      throw new Error("Compressive_Nonlinearity must be a boolean or number.");
    }
    if (Object.hasOwn(model, "Divisive_Normalisation") && parseMatlabFlag(model.Divisive_Normalisation) === null) {
      throw new Error("Divisive_Normalisation must be a boolean or number.");
    }
    if (Object.hasOwn(model, "Aperture_Mean_Response") && parseMatlabFlag(model.Aperture_Mean_Response) === null) {
      throw new Error("Aperture_Mean_Response must be a boolean or number.");
    }
    if (isFlagEnabled(model.Divisive_Normalisation)) {
      if (isFlagEnabled(model.Compressive_Nonlinearity)) {
        throw new Error("Divisive_Normalisation cannot be combined with Compressive_Nonlinearity.");
      }
      if (isFlagEnabled(model.Aperture_Mean_Response)) {
        throw new Error("Divisive_Normalisation cannot be combined with Aperture_Mean_Response.");
      }
      const n = model.Param_Names.length;
      if (n < 3) {
        throw new Error("Divisive_Normalisation requires at least 3 parameters (spatial parameters followed by Delta and NormConst).");
      }
      const rawScaled = Array.isArray(model.Scaled_Param) ? model.Scaled_Param : [model.Scaled_Param];
      const rawPos = Array.isArray(model.Only_Positive) ? model.Only_Positive : [model.Only_Positive];
      const scaledVals = rawScaled.map(parseMatlabNumber);
      const posVals = rawPos.map(parseMatlabNumber);
      if (scaledVals.length !== n || !scaledVals.every((v) => v !== null)) {
        throw new Error("Mismatch between number of parameter names & scaled-parameter flags!");
      }
      if (posVals.length !== n || !posVals.every((v) => v !== null)) {
        throw new Error("Mismatch between number of parameter names & only-positive flags!");
      }
      if (scaledVals[n - 2] !== 0 || scaledVals[n - 1] !== 0) {
        throw new Error("The last two parameters of a Divisive_Normalisation model must not be scaled (Scaled_Param = 0).");
      }
      if (Math.sign(posVals[n - 2]) === -1) {
        throw new Error("The second-to-last parameter of a Divisive_Normalisation model (Delta) must have Only_Positive = 0 or 1 (sign folding -1 changes the DN response).");
      }
      if (Math.sign(posVals[n - 1]) !== 1) {
        throw new Error("The last parameter of a Divisive_Normalisation model (NormConst) must have Only_Positive = 1.");
      }
    }
    const hasHj = Object.hasOwn(model, "Hooke_Jeeves_Steps");
    const hasNmTol = Object.hasOwn(model, "Nelder_Mead_Tolerance");
    if (explicitOptimizer === "nelder-mead" && hasHj) {
      throw new Error("Fine_Fit_Optimizer is 'nelder-mead' but Hooke_Jeeves_Steps is also set; remove Hooke_Jeeves_Steps.");
    }
    if (explicitOptimizer === "hooke-jeeves") {
      if (!hasHj) throw new Error("Fine_Fit_Optimizer is 'hooke-jeeves' but Hooke_Jeeves_Steps is missing.");
      if (hasNmTol) throw new Error("Fine_Fit_Optimizer is 'hooke-jeeves' but Nelder_Mead_Tolerance is also set; remove Nelder_Mead_Tolerance.");
    }
    if (explicitOptimizer === "bobyqa" || explicitOptimizer === "bounded-lm") {
      if (hasHj) throw new Error(`Fine_Fit_Optimizer is '${explicitOptimizer}' but Hooke_Jeeves_Steps is also set; remove Hooke_Jeeves_Steps.`);
      if (hasNmTol) throw new Error(`Fine_Fit_Optimizer is '${explicitOptimizer}' but Nelder_Mead_Tolerance is also set; remove Nelder_Mead_Tolerance.`);
    }
    if (hasNmTol && !hasHj && explicitOptimizer !== "hooke-jeeves" && explicitOptimizer !== "bobyqa" && explicitOptimizer !== "bounded-lm") {
      if (parseMatlabNumber(model.Nelder_Mead_Tolerance) === null) {
        throw new Error("Nelder_Mead_Tolerance must be a finite number.");
      }
    }
    if (hasHj) {
      const rawSteps = Array.isArray(model.Hooke_Jeeves_Steps) ? model.Hooke_Jeeves_Steps : [model.Hooke_Jeeves_Steps];
      const steps = rawSteps.map(parseMatlabNumber);
      if (!steps.every((value) => value !== null && value >= 0)) {
        throw new Error("Hooke_Jeeves_Steps values must be finite and non-negative.");
      }
      const extraNames = [];
      if (isFlagEnabled(model.Compressive_Nonlinearity)) extraNames.push("Exponent");
      if (isFitHrf(model.Hrf)) extraNames.push("RLat", "ULat", "RDisp", "UDisp", "AmpRat");
      const baseLen = model.Param_Names.length;
      const fullLen = baseLen + extraNames.length;
      if (extraNames.length === 0) {
        if (steps.length !== baseLen) {
          throw new Error("Mismatch between number of parameter names & Hooke-Jeeves step sizes!");
        }
      } else if (steps.length !== baseLen && steps.length !== fullLen) {
        const ordered = [...model.Param_Names, ...extraNames];
        throw new Error(`Mismatch between number of parameter names & Hooke-Jeeves step sizes: got ${steps.length}, expected ${baseLen} (base) or ${fullLen} (${ordered.join(", ")}).`);
      }
    }
    const fineFitRefusal = fineFitUnsupportedReason(model, analysis);
    if (fineFitRefusal) throw new Error(fineFitRefusal);
  }
  if (analysis === "rc") {
    for (const key of ["Scaling_Factor", "TR", "Hrf"]) {
      if (!(key in model)) throw new Error(`A reverse-correlation pRF model needs ${key}.`);
    }
  }
  return model;
}
