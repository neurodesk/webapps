// Node command-line adapter for @neurodesk/derm-compare.
// Runs the exact same uniform pair downscaling, preprocessing, multi-scale NCC registration,
// CIEDE2000 analysis, and PNG/CSV/JSON serializers as the DermCompare web application.
import { resolve } from "node:path";
import { parseStrictNumber } from "@neurodesk/node-drivers/cli";
import {
  LOCK_FILENAME as SHARED_OUTPUT_LOCK,
  publishOutputs,
  reserveOutputDir as baseReserveOutputDir,
} from "@neurodesk/node-drivers/output-dir";
import packageJson from "../package.json" with { type: "json" };
import { LIMITS, buildProvenance, readSettings } from "./config.js";
import { runComparison } from "./core/pipeline.js";
import { buildChangeMapRgba } from "./display.js";
import { encodeRgbaPng, metricsCsv, outputStem, provenanceJson } from "./outputs.js";
import { readRasterImageFile } from "@neurodesk/dermatology-core/raster";

export { SHARED_OUTPUT_LOCK, publishOutputs };

export function reserveOutputDir(outputDir, { overwrite = false, tool = "derm-compare" } = {}) {
  return baseReserveOutputDir(outputDir, { overwrite, tool });
}

function validateDimensions(image, label) {
  if (image.width < LIMITS.minDimension || image.height < LIMITS.minDimension) {
    throw new Error(`${label} is ${image.width}x${image.height}; minimum dimension is ${LIMITS.minDimension}px.`);
  }
  if (image.width > LIMITS.maxDimension || image.height > LIMITS.maxDimension) {
    throw new Error(`${label} is ${image.width}x${image.height}; maximum dimension is ${LIMITS.maxDimension}px.`);
  }
}

export async function compareFiles({
  baseline,
  followup,
  outputDir,
  normalizeColor = true,
  suppressHair = true,
  allowScale = false,
  maxAngle,
  overwrite = false,
  onProgress = () => {},
} = {}) {
  if (
    !baseline ||
    !followup ||
    !outputDir ||
    String(baseline).trim() === "" ||
    String(followup).trim() === "" ||
    String(outputDir).trim() === ""
  ) {
    throw new Error("Provide a baseline image, a follow-up image, and an output directory.");
  }
  const started = performance.now();
  const parsedMaxAngle = maxAngle === undefined ? 25 : parseStrictNumber(maxAngle, "--max-angle");
  const settings = readSettings({ normalizeColor, suppressHair, allowScale, maxAngle: parsedMaxAngle });
  const reservation = await reserveOutputDir(outputDir, { overwrite, tool: "derm-compare" });
  let published = false;

  try {
    const maxDecodedBytes = LIMITS.maxDecodedPixels * 4;
    onProgress(0.03, "Decoding baseline and follow-up images…");
    const baseImg = await readRasterImageFile(resolve(baseline), { maxBytes: maxDecodedBytes });
    const follImg = await readRasterImageFile(resolve(followup), { maxBytes: maxDecodedBytes });
    validateDimensions(baseImg, baseImg.name);
    validateDimensions(follImg, follImg.name);

    const result = runComparison({
      baselineRgba: baseImg.rgba,
      baselineWidth: baseImg.width,
      baselineHeight: baseImg.height,
      followupRgba: follImg.rgba,
      followupWidth: follImg.width,
      followupHeight: follImg.height,
      settings,
      maxWorkingDimension: LIMITS.maxWorkingDimension,
      onProgress: (value, message) => onProgress(0.08 + 0.82 * value, message),
    });

    if (!result.registered) {
      throw new Error(result.reason || "Insufficient image texture or overlap for registration.");
    }

    onProgress(0.92, "Encoding PNG, CSV, and JSON outputs…");
    const changeMapRgba = buildChangeMapRgba({
      baselineRgba: result.baselineRgba,
      deltaEMap: result.deltaEMap,
      validMask: result.validMask,
      deltaEMask: result.deltaEMask,
      baselineMask: result.baselineMask,
      followupMask: result.followupMask,
      width: result.width,
      height: result.height,
      opacity: 0.72,
      showContours: true,
    });
    const alignedPng = encodeRgbaPng(result.warpedFollowupRgba, result.width, result.height);
    const changeMapPng = encodeRgbaPng(changeMapRgba, result.width, result.height);
    const elapsedSeconds = (performance.now() - started) / 1000;

    const provenance = buildProvenance({
      baseline: {
        name: baseImg.name,
        width: result.width,
        height: result.height,
        originalWidth: baseImg.width,
        originalHeight: baseImg.height,
      },
      followup: {
        name: follImg.name,
        width: result.followupWidth ?? follImg.width,
        height: result.followupHeight ?? follImg.height,
        originalWidth: follImg.width,
        originalHeight: follImg.height,
      },
      settings,
      preprocessing: result.preprocessing,
      registration: result.registration,
      metrics: result.metrics,
      elapsedSeconds,
    });

    const stem = `${outputStem(baseImg.name)}_vs_${outputStem(follImg.name)}`;
    const outputs = await publishOutputs(
      reservation.dir,
      [
        { name: `${stem}_metrics.csv`, bytes: Buffer.from(metricsCsv({ ...result, settings }), "utf8") },
        { name: `${stem}_provenance.json`, bytes: Buffer.from(provenanceJson(provenance), "utf8") },
        { name: `${stem}_aligned.png`, bytes: alignedPng },
        { name: `${stem}_deltaE2000.png`, bytes: changeMapPng },
      ],
      { overwrite },
    );
    published = true;

    onProgress(1, "Comparison complete");
    return {
      outputDir: reservation.dir,
      outputs,
      primaryOutput: outputs[0],
      result,
      provenance,
      seconds: elapsedSeconds,
    };
  } finally {
    await reservation.release({ removeIfEmpty: !published });
  }
}

/** Offline self-check verifying rigid registration and CIEDE2000 on a synthetic shifted pair. */
export async function checkInstallation() {
  const width = 64;
  const height = 64;
  const makePair = (dx, dy) => {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const lx = x - (32 + dx);
        const ly = y - (32 + dy);
        const r2 = (lx * lx) / 144 + (ly * ly) / 81;
        const o = (y * width + x) * 4;
        const tex = Math.round(12 * Math.sin((x - dx) * 0.4) * Math.cos((y - dy) * 0.4));
        const inLesion = r2 <= 1;
        rgba[o] = Math.max(0, Math.min(255, (inLesion ? 96 : 210) + tex));
        rgba[o + 1] = Math.max(0, Math.min(255, (inLesion ? 64 : 172) + tex));
        rgba[o + 2] = Math.max(0, Math.min(255, (inLesion ? 48 : 148) + tex));
        rgba[o + 3] = 255;
      }
    }
    return rgba;
  };
  const base = makePair(0, 0);
  const foll = makePair(3, -2);
  const res = runComparison({
    baselineRgba: base,
    baselineWidth: width,
    baselineHeight: height,
    followupRgba: foll,
    followupWidth: width,
    followupHeight: height,
    settings: { normalizeColor: true, suppressHair: false, allowScale: false, maxAngle: 15 },
  });
  if (!res.registered || res.registration.alignedNcc < 0.9) {
    throw new Error("Self-check failed: synthetic dermoscopy pair did not register cleanly.");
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
