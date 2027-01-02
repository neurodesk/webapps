// Node command-line adapter for @neurodesk/dermoscope.
// Runs the exact same DullRazor, Shades of Gray, Otsu segmentation, ABCD morphometry,
// and PNG/CSV/JSON serializers as the Dermoscope ABCD web application.
import { resolve } from "node:path";
import { parseStrictNumber } from "@neurodesk/node-drivers/cli";
import {
  LOCK_FILENAME as SHARED_OUTPUT_LOCK,
  publishOutputs,
  reserveOutputDir as baseReserveOutputDir,
} from "@neurodesk/node-drivers/output-dir";
import packageJson from "../package.json" with { type: "json" };
import { readSettings } from "./config.js";
import { runDermoscopyPipeline } from "./core/pipeline.js";
import { encodeMaskPng, encodeRgbaPng, metricsCsv, outputStem, provenanceRecord } from "./outputs.js";
import { readRasterImageFile } from "@neurodesk/dermatology-core/raster";

export const MAX_DECODED_BYTES = 128 * 1024 * 1024;
export { SHARED_OUTPUT_LOCK, publishOutputs };

export function reserveOutputDir(outputDir, { overwrite = false, tool = "dermoscope" } = {}) {
  return baseReserveOutputDir(outputDir, { overwrite, tool });
}

export function resolvePixelsPerMm({ pixelsPerMm, mmPerPixel } = {}) {
  const hasPpm = pixelsPerMm !== undefined;
  const hasMpp = mmPerPixel !== undefined;
  if (hasPpm && hasMpp) {
    throw new Error("Specify either --pixels-per-mm or --mm-per-pixel, not both.");
  }
  if (hasMpp) {
    const mpp = parseStrictNumber(mmPerPixel, "--mm-per-pixel");
    if (mpp <= 0) {
      throw new Error("--mm-per-pixel must be a positive finite number.");
    }
    return 1 / mpp;
  }
  if (hasPpm) {
    return parseStrictNumber(pixelsPerMm, "--pixels-per-mm");
  }
  return 0;
}

export async function analyzeFile({
  input,
  outputDir,
  removeHair = true,
  colorConstancy = true,
  thresholdBias,
  pixelsPerMm,
  mmPerPixel,
  differentialStructures,
  overwrite = false,
  onProgress = () => {},
} = {}) {
  if (!input || !outputDir || String(input).trim() === "" || String(outputDir).trim() === "") {
    throw new Error("Provide an input JPEG/PNG image and an output directory.");
  }
  const started = performance.now();
  const resolvedPpm = resolvePixelsPerMm({ pixelsPerMm, mmPerPixel });
  const parsedThresholdBias =
    thresholdBias === undefined ? 0 : parseStrictNumber(thresholdBias, "--threshold-bias");
  const parsedDifferentialStructures =
    differentialStructures === undefined
      ? 0
      : parseStrictNumber(differentialStructures, "--differential-structures");
  const settings = readSettings({
    removeHair,
    colorConstancy,
    thresholdBias: parsedThresholdBias,
    pixelsPerMm: resolvedPpm,
    differentialStructures: parsedDifferentialStructures,
  });

  const reservation = await reserveOutputDir(outputDir, { overwrite, tool: "dermoscope" });
  let published = false;

  try {
    onProgress(0.05, "Decoding input image…");
    const decoded = await readRasterImageFile(resolve(input), { maxBytes: MAX_DECODED_BYTES });
    const run = runDermoscopyPipeline(decoded.rgba, decoded.width, decoded.height, settings, {
      onProgress: (value, message) => onProgress(0.1 + 0.8 * value, message),
    });

    onProgress(0.92, "Writing PNG, CSV, and JSON outputs…");
    const inputMeta = { name: decoded.name, size: decoded.size, format: decoded.format };
    const stem = outputStem(decoded.name);
    const preprocessedBytes = encodeRgbaPng(run.preprocessedRgba, run.width, run.height);
    const maskBytes = encodeMaskPng(run.mask, run.width, run.height);
    const csvText = metricsCsv(run, decoded.name);
    const record = provenanceRecord(run, inputMeta);
    const jsonText = `${JSON.stringify(record, null, 2)}\n`;

    const outputs = await publishOutputs(
      reservation.dir,
      [
        { name: `${stem}_abcd_metrics.csv`, bytes: Buffer.from(csvText, "utf8") },
        { name: `${stem}_provenance.json`, bytes: Buffer.from(jsonText, "utf8") },
        { name: `${stem}_preprocessed.png`, bytes: preprocessedBytes },
        { name: `${stem}_mask.png`, bytes: maskBytes },
      ],
      { overwrite },
    );
    published = true;

    const seconds = (performance.now() - started) / 1000;
    onProgress(1, "Analysis complete");
    return {
      outputDir: reservation.dir,
      outputs,
      primaryOutput: outputs[0],
      run,
      provenance: record,
      seconds,
    };
  } finally {
    await reservation.release({ removeIfEmpty: !published });
  }
}

/** Offline self-check running the full Dermoscope ABCD pipeline on a synthetic lesion image. */
export async function checkInstallation() {
  const width = 64;
  const height = 64;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - 32;
      const dy = y - 32;
      const inLesion = dx * dx + dy * dy <= 14 * 14;
      const o = (y * width + x) * 4;
      rgba[o] = inLesion ? 92 : 212;
      rgba[o + 1] = inLesion ? 58 : 172;
      rgba[o + 2] = inLesion ? 44 : 148;
      rgba[o + 3] = 255;
    }
  }
  const result = runDermoscopyPipeline(rgba, width, height, { removeHair: true, colorConstancy: true });
  if (!result.segmented || result.abcd.geometry.areaPx <= 0) {
    throw new Error("Self-check failed: synthetic lesion was not segmented.");
  }
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
  };
}
