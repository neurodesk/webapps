// The job specification for one histo2mri section: validation and the `histo2mri register` argv.
// DOM-free (test/spec.test.js). The rules mirror histo2mri's command line
// (histo2mri/cli.py): --histo-pixel-size takes one value or X Y in micrometres, --cleanslide
// makes the tissue mask itself and needs square pixels, --flip takes letters from
// x/y applied after --rotation (degrees, counter-clockwise), and --ransac-sample-size (default 5)
// is the number of matches per RANSAC TPS hypothesis; small or sparse sections need 3.
// --preprocess-mri (histo2mri 0.2.0) prepares the raw T1w first (N4, SynthSeg 2.0 brain mask,
// crop, isotropic resampling) and makes the brain mask, so --mri-mask is then left out.
//
// Pixel size and mounting are never defaulted: a wrong pixel size silently rescales every
// cleanslide filter and a wrong flip registers plausibly onto the wrong side.
import { ORIENTATIONS, isMirrored, normalizeDegrees } from "./section-geometry.js";

export const PROFILES = Object.freeze(["default", "he-cblock"]);
export const FLIPS = Object.freeze(["", "x", "y", "xy"]);
export const DEFAULT_BACKGROUND_THRESHOLD = "240";
export const DEFAULT_RANSAC_SAMPLE_SIZE = 5;
export const MIN_RANSAC_SAMPLE_SIZE = 3;

const NIFTI = /\.nii(\.gz)?$/i;
const SLIDE = /\.(tiff?|png|jpe?g)$/i;
const CLEANSLIDE_SLIDE = /\.(tiff?|png)$/i;
const MASK = /\.(tiff?|png)$/i;

// Micrometres per TIFF resolution unit.
const MICROMETRES = {
  nm: 1e-3,
  um: 1,
  "µm": 1,
  "μm": 1,
  micron: 1,
  microns: 1,
  micrometer: 1,
  micrometre: 1,
  mm: 1000,
  millimeter: 1000,
  millimetre: 1000,
  centimeter: 10000,
  cm: 10000,
  inch: 25400,
};

/** A number as text: `digits` significant digits, no trailing zeros. */
export function formatNumber(value, digits = 6) {
  return String(Number(value.toPrecision(digits)));
}

/** "4", "4 5", "4, 5" or "4 × 5" (micrometres) → { values } or { error }. */
export function parsePixelSize(text) {
  const parts = String(text ?? "").trim().split(/\s*[,;×]\s*|\s+/).filter(Boolean);
  if (!parts.length) return { error: "Enter the pixel size (µm) first: the slide records no calibrated size." };
  if (parts.length > 2) return { error: "Give one pixel size, or X and Y." };
  const values = parts.map(Number);
  if (values.some((value) => !Number.isFinite(value) || value <= 0)) return { error: "The pixel size must be a positive number of µm." };
  return { values: values.length === 2 && values[0] === values[1] ? [values[0]] : values };
}

/**
 * What a TIFF says about its pixel size (readTiffImage's `pixelSize`, `declaredSpacing` and
 * metadata kind). OME and ImageJ calibrations are exact; a plain TIFF's resolution tags are
 * often a nominal dpi, so they are only a hint the person has to apply.
 */
export function pixelSizeFromTiff({ pixelSize = null, declaredSpacing = null, kind = "baseline" } = {}) {
  if (pixelSize?.x > 0 && pixelSize?.y > 0) {
    return { exact: { x: pixelSize.x, y: pixelSize.y, source: `${kind === "ome" ? "OME-TIFF" : "ImageJ TIFF"} metadata` }, hint: null };
  }
  const unit = declaredSpacing?.unit ? String(declaredSpacing.unit).toLowerCase() : null;
  const factor = unit ? MICROMETRES[unit] : null;
  if (!factor || !(declaredSpacing.x > 0) || !(declaredSpacing.y > 0)) return { exact: null, hint: null };
  const x = declaredSpacing.x * factor;
  const y = declaredSpacing.y * factor;
  const size = Math.abs(x - y) / x < 1e-6 ? formatNumber(x, 4) : `${formatNumber(x, 4)} × ${formatNumber(y, 4)}`;
  const dpi = unit === "inch" ? ` (${formatNumber(1 / declaredSpacing.x, 4)} dpi)` : "";
  return { exact: null, hint: { x, y, text: `File tags suggest ≈ ${size} µm${dpi}` } };
}

/** One value for square pixels, else X Y, as --histo-pixel-size takes it. */
export function pixelSizeText(x, y = x) {
  return Math.abs(x - y) <= 1e-9 * Math.max(x, y) ? formatNumber(x) : `${formatNumber(x)} ${formatNumber(y)}`;
}

/** The rotation field: empty means not set. */
export function parseRotation(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { error: "Set the in-plane rotation (0 if none)." };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { error: "The rotation must be a number of degrees." };
  return { value: normalizeDegrees(value) };
}

export function parseBackgroundThreshold(text) {
  const trimmed = String(text ?? "").trim().toLowerCase();
  if (trimmed === "auto") return { value: "auto" };
  if (!/^\d+$/.test(trimmed) || Number(trimmed) > 255) return { error: "Use a grey level 0–255, or auto." };
  return { value: String(Number(trimmed)) };
}

/** The RANSAC sample size field: empty means histo2mri's default (5). */
export function parseRansacSampleSize(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { value: DEFAULT_RANSAC_SAMPLE_SIZE };
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < MIN_RANSAC_SAMPLE_SIZE) {
    return { error: `The RANSAC sample size must be a whole number of at least ${MIN_RANSAC_SAMPLE_SIZE}.` };
  }
  return { value: Number(trimmed) };
}

function stem(name) {
  return name.replace(/\.ome\.tiff?$/i, "").replace(/\.nii\.gz$/i, "").replace(/\.[^.]+$/, "");
}

/**
 * Every problem that keeps the section from being exported, keyed by field.
 * @param {object} state What the form holds: files ({ name } or null), cleanslide, preprocessMri, threshold,
 *   profile, ransacSampleSize (text; empty = 5), pixelSize ({ text }: filled from calibrated metadata or typed, never defaulted), orientation,
 *   rotation (text) and flip (null = unset).
 */
export function validate(state) {
  const errors = {};
  const need = (field, file, pattern, message) => {
    if (!file) errors[field] = message;
    else if (pattern && !pattern.test(file.name)) errors[field] = `${file.name}: ${message.replace(/^Load /, "use ")}`;
  };
  need("mri", state.mri, NIFTI, "Load the MRI (NIfTI).");
  need("histology", state.histology, state.cleanslide ? CLEANSLIDE_SLIDE : SLIDE,
    state.cleanslide ? "Load the raw slide (TIFF or PNG)." : "Load the histology (TIFF, PNG or JPEG).");
  if (!state.preprocessMri) need("brainMask", state.brainMask, NIFTI, "Load the brain mask (NIfTI).");
  if (!state.cleanslide) need("tissueMask", state.tissueMask, MASK, "Load the tissue mask (TIFF or PNG).");

  const pixel = parsePixelSize(state.pixelSize?.text);
  if (pixel.error) errors.pixelSize = pixel.error;
  else if (state.cleanslide && pixel.values.length === 2) errors.pixelSize = "cleanslide needs square pixels; give one value.";

  if (!ORIENTATIONS.includes(state.orientation)) errors.orientation = "Set the cutting plane.";
  const rotation = parseRotation(state.rotation);
  if (rotation.error) errors.rotation = rotation.error;
  if (!FLIPS.includes(state.flip)) errors.flip = "Set the flip (None if not mirrored).";
  if (state.cleanslide) {
    const threshold = parseBackgroundThreshold(state.threshold);
    if (threshold.error) errors.threshold = threshold.error;
  }
  if (!PROFILES.includes(state.profile)) errors.profile = "Choose a profile.";
  const ransac = parseRansacSampleSize(state.ransacSampleSize);
  if (ransac.error) errors.ransacSampleSize = ransac.error;
  return { errors, ready: Object.keys(errors).length === 0 };
}

/** Shell-quote one argument for bash. */
export function shellQuote(argument) {
  if (argument === "") return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replace(/'/g, "'\\''")}'`;
}

function safeFileArg(name) {
  return name.startsWith("-") ? `./${name}` : name;
}

/**
 * The run: `histo2mri register` argv and its shell command.
 * Throws when `validate(state)` is not ready.
 */
export function buildRun(state) {
  const { errors, ready } = validate(state);
  if (!ready) throw new Error(Object.values(errors)[0]);
  const [x, y = x] = parsePixelSize(state.pixelSize.text).values;
  const rotation = parseRotation(state.rotation).value;
  const prefix = `out/${stem(state.histology.name)}`;
  const argv = ["histo2mri", "register", "--histo", safeFileArg(state.histology.name)];
  if (!state.cleanslide) argv.push("--histo-mask", safeFileArg(state.tissueMask.name));
  argv.push("--mri", safeFileArg(state.mri.name));
  if (!state.preprocessMri) argv.push("--mri-mask", safeFileArg(state.brainMask.name));
  argv.push(
    "-o", prefix,
    "--orientation", state.orientation,
    "--histo-pixel-size", ...pixelSizeText(x, y).split(" "),
    "--rotation", formatNumber(rotation),
    "--flip", state.flip,
  );
  if (state.cleanslide) argv.push("--cleanslide", "--cleanslide-background-threshold", parseBackgroundThreshold(state.threshold).value);
  if (state.preprocessMri) argv.push("--preprocess-mri");
  argv.push("--profile", state.profile);
  const ransac = parseRansacSampleSize(state.ransacSampleSize).value;
  if (ransac !== DEFAULT_RANSAC_SAMPLE_SIZE) argv.push("--ransac-sample-size", String(ransac));

  return {
    argv,
    command: commandText(argv),
    mirrored: isMirrored(state.flip),
  };
}

/** Export one section using the BIDS App label filters. */
export function buildBidsRun(state, { dataset, output = "out", subject, sample, stain }) {
  const { errors, ready } = validate(state);
  if (!ready) throw new Error(Object.values(errors)[0]);
  if (!subject || !sample) throw new Error("Choose a BIDS subject and section.");
  const input = dataset.startsWith("-") ? `./${dataset}` : dataset;
  const argv = ["histo2mri", "bids", input, output, "participant",
    "--participant-label", subject.replace(/^sub-/, ""), "--sample-label", sample];
  if (stain) argv.push("--stain-label", stain);
  if (state.cleanslide) argv.push("--cleanslide", "--cleanslide-background-threshold", parseBackgroundThreshold(state.threshold).value);
  if (state.preprocessMri) argv.push("--preprocess-mri");
  argv.push("--profile", state.profile);
  const ransac = parseRansacSampleSize(state.ransacSampleSize).value;
  if (ransac !== DEFAULT_RANSAC_SAMPLE_SIZE) argv.push("--ransac-sample-size", String(ransac));
  return { argv, command: commandText(argv, 5), mirrored: isMirrored(state.flip) };
}

/** The argv as a bash command, one option and its values per line. */
export function commandText(argv, positional = 2, heading = argv.slice(0, positional).map(shellQuote).join(" ")) {
  const lines = [heading];
  let current = null;
  for (const argument of argv.slice(positional)) {
    const quoted = shellQuote(argument);
    if (/^--?[A-Za-z][A-Za-z0-9-]*$/.test(argument)) {
      if (current) lines.push(current);
      current = quoted;
    } else {
      current = current ? `${current} ${quoted}` : quoted;
    }
  }
  if (current) lines.push(current);
  return lines.join(" \\\n  ");
}
