// Downloadable artifact serializers for HistoQC:
// - 8-bit binary QC mask PNGs (usable tissue + artifact masks)
// - RGBA fused QC overlay PNG
// - HistoQC-style tab-separated results.tsv (includes HistoQC column subset plus web QC summary fields)
// - Structured provenance & quantitative QC JSON report

import { encode } from "fast-png";
import { APP } from "./config.js";

/** Strip known slide extensions cleanly to build output filename stems. */
export function outputStem(filename = "slide") {
  return (
    String(filename)
      .replace(/\.(?:ome\.tiff?|tiff?|svs|png|jpe?g|webp|bmp)$/i, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "_") || "slide"
  );
}

/** Encode a 0/1 binary mask as an 8-bit single-channel grayscale PNG (0 or 255). */
export function encodeMaskPng(mask, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = mask[i] ? 255 : 0;
  }
  return encode({ width, height, data: gray, channels: 1, depth: 8 });
}

/** Encode a 4-channel RGBA Uint8ClampedArray/Uint8Array as an 8-bit PNG. */
export function encodeRgbaPng(rgba, width, height) {
  const data =
    rgba instanceof Uint8Array
      ? rgba
      : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return encode({ width, height, data, channels: 4, depth: 8 });
}

/**
 * Encode a multi-class QC artifact overlay (RGBA PNG):
 * green = usable tissue, cyan = pen marks, orange = blurry, magenta = tissue folds,
 * red = dark artifacts, amber = smooth/coverslip, indigo = fat-like adipose removal.
 */
export function buildCompositeOverlayRgba(baseRgba, masks, width, height, visible = {}, opacity = 0.5) {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  const alpha = Math.max(0, Math.min(1, opacity));

  const showUsable = visible.usable !== false;
  const showPen = visible.pen !== false;
  const showBlur = visible.blur !== false;
  const showFold = visible.fold !== false;
  const showDark = visible.dark !== false;
  const showSmooth = visible.smooth !== false;
  const showFatlike = visible.fatlike !== false;

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const br = baseRgba[o];
    const bg = baseRgba[o + 1];
    const bb = baseRgba[o + 2];

    let cr = -1;
    let cg = 0;
    let cb = 0;
    let a = alpha;

    if (showPen && masks.pen?.[i]) {
      cr = 6; cg = 182; cb = 212; a = Math.min(0.85, alpha + 0.25);
    } else if (showBlur && masks.blur?.[i]) {
      cr = 249; cg = 115; cb = 22; a = Math.min(0.8, alpha + 0.15);
    } else if (showFold && masks.fold?.[i]) {
      cr = 217; cg = 70; cb = 239; a = Math.min(0.8, alpha + 0.15);
    } else if (showDark && masks.dark?.[i]) {
      cr = 239; cg = 68; cb = 68; a = Math.min(0.8, alpha + 0.15);
    } else if (showSmooth && masks.smooth?.[i]) {
      cr = 234; cg = 179; cb = 8; a = Math.min(0.75, alpha + 0.1);
    } else if (showFatlike && masks.fatlike?.[i]) {
      cr = 129; cg = 140; cb = 248; a = Math.min(0.75, alpha + 0.1);
    } else if (showUsable && masks.usable?.[i]) {
      cr = 34; cg = 197; cb = 94; a = alpha * 0.65;
    }

    if (cr >= 0 && a > 0) {
      const ia = 1 - a;
      out[o] = Math.round(br * ia + cr * a);
      out[o + 1] = Math.round(bg * ia + cg * a);
      out[o + 2] = Math.round(bb * ia + cb * a);
    } else {
      out[o] = br;
      out[o + 1] = bg;
      out[o + 2] = bb;
    }
    out[o + 3] = 255;
  }
  return out;
}

const TSV_COLUMNS = [
  "filename",
  "image_bounding_box",
  "base_mag",
  "type",
  "levels",
  "height",
  "width",
  "work_height",
  "work_width",
  "mpp_x",
  "mpp_y",
  "comment",
  "qc_status",
  "pixels_to_use",
  "usable_tissue_percent",
  "initial_tissue_percent",
  "pieces_of_tissue",
  "bright",
  "dark",
  "pen_markings",
  "tissue_folds",
  "flat_areas",
  "fatlike_tissue_removed_num_regions",
  "fatlike_tissue_removed_percent",
  "small_tissue_filled_num_regions",
  "small_tissue_filled_percent",
  "small_tissue_removed_num_regions",
  "small_tissue_removed_percent",
  "blurry_removed_num_regions",
  "blurry_removed_percent",
  "spur_pixels",
  "areaThresh",
  "pen_percent_of_tissue",
  "blur_percent_of_tissue",
  "fold_percent_of_tissue",
  "dark_percent_of_tissue",
  "dark_excluded_percent_of_tissue",
  "smooth_percent_of_tissue",
  "smooth_excluded_percent_of_tissue",
  "fatlike_percent_of_tissue",
  "fatlike_excluded_percent_of_tissue",
  "tenenGrad_contrast",
  "michelson_contrast",
  "rms_contrast",
  "laplacian_variance",
  "grayscale_brightness",
  "grayscale_brightness_std",
  "chan1_brightness",
  "chan1_brightness_std",
  "chan2_brightness",
  "chan2_brightness_std",
  "chan3_brightness",
  "chan3_brightness_std",
  "chan1_brightness_YUV",
  "chan1_brightness_std_YUV",
  "chan2_brightness_YUV",
  "chan2_brightness_std_YUV",
  "chan3_brightness_YUV",
  "chan3_brightness_std_YUV",
  "deconv_c0_mean",
  "deconv_c0_std",
  "deconv_c1_mean",
  "deconv_c1_std",
  "deconv_c2_mean",
  "deconv_c2_std",
  "warnings",
];

/**
 * Sanitize a TSV cell against control-character injection and spreadsheet formula
 * injection (`=`, `+`, `-`, `@` prefixes on non-numeric strings).
 */
export function sanitizeTsvCell(val, { escapeFormulas = true } = {}) {
  if (val === null || val === undefined) return "NA";
  if (typeof val === "number") {
    return Number.isFinite(val) ? String(val) : "NA";
  }
  const clean = String(val).replace(/[\t\r\n]+/g, " ");
  if (escapeFormulas && /^[=+\-@]/.test(clean)) {
    return `'${clean}`;
  }
  return clean;
}

/**
 * Format a HistoQC-style tab-separated `results.tsv` report.
 */
export function formatResultsTsv(run, { escapeFormulas = true } = {}) {
  const stepNames = run.steps.map((s) => s.module).join(" ");
  const headerLines = [
    `#app:\t${APP.id}\t${APP.version}`,
    `#pipeline:\t${stepNames}`,
    `#dataset:${TSV_COLUMNS.join("\t")}`,
  ];
  const row = TSV_COLUMNS.map((col) => sanitizeTsvCell(run.metrics[col], { escapeFormulas })).join("\t");
  return `${headerLines.join("\n")}\n${row}\n`;
}

/**
 * Build a structured JSON QC and provenance report.
 */
export function buildReportJson(run) {
  return {
    schemaVersion: 1,
    app: APP.id,
    version: APP.version,
    generatedAt: new Date().toISOString(),
    slide: run.slideInfo,
    qcStatus: run.qcStatus,
    flags: run.flags,
    warnings: run.warnings,
    elapsedMs: run.elapsedMs,
    parameters: run.config,
    stainChannels: run.stainChannels,
    penCountsByColor: run.penCountsByColor,
    steps: run.steps,
    metrics: run.metrics,
    histogram: run.histogram,
  };
}

/**
 * Materialize all downloadable `File` artifacts for one HistoQC run.
 */
export function buildOutputFiles(run, baseRgba) {
  const stem = outputStem(run.slideInfo?.filename ?? "slide");
  const { width, height, masks } = run;

  const maskUseBytes = encodeMaskPng(masks.usable, width, height);
  const fusedRgba = buildCompositeOverlayRgba(baseRgba, masks, width, height, {}, 0.5);
  const fusedBytes = encodeRgbaPng(fusedRgba, width, height);

  // Combined artifact union mask (pen | blur | fold | dark | smooth | fatlike)
  const artifactUnion = new Uint8Array(width * height);
  for (let i = 0; i < artifactUnion.length; i++) {
    if (
      masks.pen[i] ||
      masks.blur[i] ||
      masks.fold[i] ||
      masks.dark[i] ||
      masks.smooth[i] ||
      masks.fatlike[i]
    ) {
      artifactUnion[i] = 1;
    }
  }
  const artifactsBytes = encodeMaskPng(artifactUnion, width, height);

  const tsvText = formatResultsTsv(run, { escapeFormulas: true });
  const jsonText = `${JSON.stringify(buildReportJson(run), null, 2)}\n`;

  return {
    usableMask: new File([maskUseBytes], `${stem}_mask_use.png`, { type: "image/png" }),
    artifactMask: new File([artifactsBytes], `${stem}_artifacts_mask.png`, { type: "image/png" }),
    overlay: new File([fusedBytes], `${stem}_qc_overlay.png`, { type: "image/png" }),
    tsv: new File([tsvText], `${stem}_histoqc_results.tsv`, { type: "text/tab-separated-values" }),
    json: new File([jsonText], `${stem}_histoqc_report.json`, { type: "application/json" }),
  };
}
