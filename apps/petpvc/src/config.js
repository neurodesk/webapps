// DOM-independent app configuration, validation, and provenance helpers for PETPVC.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import {
  DEFAULT_ITERATIONS,
  MAX_IY_ITERATIONS,
  MAX_RL_ITERATIONS,
  METHODS,
  MIN_ITERATIONS,
  PETPVC_ORACLE_ITK_VERSION,
  PETPVC_UPSTREAM_COMMIT,
  PETPVC_UPSTREAM_VERSION,
  methodRequiresMask,
  petpvcNativeCommands,
} from "@neurodesk/petpvc";

export const APP = Object.freeze({
  id: "petpvc",
  title: automation.title,
  version: packageJson.version,
  upstreamVersion: PETPVC_UPSTREAM_VERSION,
});

const params = automation.operations.correct.parameters;
export const SETTINGS = Object.freeze({
  method: Object.freeze({ values: METHODS, default: params.method.default }),
  fwhmX: Object.freeze({ min: params.fwhmX.minimum, max: params.fwhmX.maximum, default: params.fwhmX.default }),
  fwhmY: Object.freeze({ min: params.fwhmY.minimum, max: params.fwhmY.maximum, default: params.fwhmY.default }),
  fwhmZ: Object.freeze({ min: params.fwhmZ.minimum, max: params.fwhmZ.maximum, default: params.fwhmZ.default }),
  iterations: Object.freeze({
    min: MIN_ITERATIONS,
    maxByMethod: Object.freeze({ IY: MAX_IY_ITERATIONS, RL: MAX_RL_ITERATIONS }),
    default: DEFAULT_ITERATIONS,
  }),
});

export const METHOD_LABELS = Object.freeze({
  IY: "Iterative Yang (IY)",
  RBV: "Region-Based Voxel-wise (RBV)",
  GTM: "Geometric Transfer Matrix (GTM)",
  RL: "Richardson-Lucy (RL)",
});

export function methodUsesIterations(method) {
  return method === "IY" || method === "RL";
}

export function maxIterationsForMethod(method) {
  return SETTINGS.iterations.maxByMethod[method] ?? MAX_IY_ITERATIONS;
}

/** Validate and normalize form or WebMCP settings for PETPVC. */
export function petpvcSettings(values = {}) {
  const method = String(values.method ?? SETTINGS.method.default).toUpperCase();
  if (!METHODS.includes(method)) {
    throw new Error(`Unsupported method "${values.method}". Choose one of: ${METHODS.join(", ")}.`);
  }

  const axes = [
    ["fwhmX", "FWHM X"],
    ["fwhmY", "FWHM Y"],
    ["fwhmZ", "FWHM Z"],
  ];
  const fwhm = {};
  for (const [key, label] of axes) {
    const raw = values[key] ?? SETTINGS[key].default;
    const num = Number(raw);
    const { min, max } = SETTINGS[key];
    if (!Number.isFinite(num) || num < min || num > max) {
      throw new Error(`${label} must be a number from ${min} to ${max} mm.`);
    }
    fwhm[key] = num;
  }

  const maxIter = maxIterationsForMethod(method);
  const rawIter = values.iterations ?? SETTINGS.iterations.default;
  const iterations = methodUsesIterations(method) ? Number(rawIter) : SETTINGS.iterations.default;
  if (methodUsesIterations(method)) {
    if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > maxIter) {
      throw new Error(`Iterations for ${method} must be a whole number from ${MIN_ITERATIONS} to ${maxIter}.`);
    }
  }

  return {
    method,
    fwhmX: fwhm.fwhmX,
    fwhmY: fwhm.fwhmY,
    fwhmZ: fwhm.fwhmZ,
    fwhmMm: [fwhm.fwhmX, fwhm.fwhmY, fwhm.fwhmZ],
    iterations,
  };
}

/** Strip .nii.gz or .nii to form clean PETPVC output filename stems. */
export function stemName(filename) {
  return String(filename || "pet").replace(/\.nii(\.gz)?$/i, "");
}

export function outputFileName(petName, suffix, ext = ".nii.gz") {
  return `${stemName(petName)}_${suffix}${ext}`;
}

export function formatNumericValue(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (abs >= 10) return value.toFixed(2);
  if (abs >= 0.1 || abs === 0) return value.toFixed(3);
  return value.toExponential(2);
}

/** Build reproducible provenance and matching native PETPVC CLI commands. */
export function provenance({
  petName,
  maskName = null,
  maskKind = null,
  settings,
  conditionNumber = null,
  zeroDenominatorVoxels = 0,
}) {
  const suffix = settings.method.toLowerCase();
  const outputName = settings.method === "GTM"
    ? outputFileName(petName, "gtm", ".tsv")
    : outputFileName(petName, `pvc_${suffix}`, ".nii.gz");
  const commands = petpvcNativeCommands({
    petName,
    maskName,
    maskKind,
    outputName,
    method: settings.method,
    fwhmMm: settings.fwhmMm,
    iterations: settings.iterations,
  });

  return {
    method: `UCL/PETPVC v${PETPVC_UPSTREAM_VERSION} (${METHOD_LABELS[settings.method]})`,
    module: {
      package: "@neurodesk/petpvc",
      upstreamCommit: PETPVC_UPSTREAM_COMMIT,
      oracleItkVersion: PETPVC_ORACLE_ITK_VERSION,
    },
    settings: {
      method: settings.method,
      fwhmMm: settings.fwhmMm,
      iterations: methodUsesIterations(settings.method) ? settings.iterations : null,
    },
    pet: petName,
    mask: methodRequiresMask(settings.method) || maskName ? maskName : null,
    maskKind,
    conditionNumber,
    zeroDenominatorVoxels,
    nativeCommands: commands,
    nativeCommand: commands.join(" && "),
  };
}
