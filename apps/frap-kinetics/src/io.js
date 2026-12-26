// Shared TIFF/OME-TIFF + CSV/TSV FRAP input decoding and lossless bitmask TIFF encoding.
// Uses only @neurodesk/webapp-components/file-io/tiff and @neurodesk/frap-kinetics.

import {
  parseImagejDescription,
  parseOmeDescription,
  readTiffDescription,
  readTiffStack,
  writeTiffStack,
} from "@neurodesk/webapp-components/file-io/tiff";
import { analyzeFrapMovie, analyzeFrapTable, parseFrapTable } from "@neurodesk/frap-kinetics";

const TIME_SCALE_SEC = {
  ns: 1e-9,
  us: 1e-6,
  "µs": 1e-6,
  ms: 1e-3,
  s: 1,
  sec: 1,
  second: 1,
  seconds: 1,
  min: 60,
  h: 3600,
};

export function isTiffFileName(name) {
  return /\.(?:tif|tiff|ome\.tif|ome\.tiff)$/i.test(String(name ?? ""));
}

/**
 * Parse per-plane OME `<Plane TheZ="0" TheC="0" TheT="k" DeltaT="..." DeltaTUnit="..."/>` timestamps.
 */
export function parseOmePlaneTimes(description, expectedFrames) {
  const xml = String(description ?? "");
  if (!xml) return null;
  const planes = [];
  const re = /<(?:[\w.-]+:)?Plane\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[1];
    const tMatch = attrs.match(/\bTheT\s*=\s*["'](\d+)["']/);
    const dtMatch = attrs.match(/\bDeltaT\s*=\s*["']([^"']+)["']/);
    if (!tMatch || !dtMatch) continue;
    const unitMatch = attrs.match(/\bDeltaTUnit\s*=\s*["']([^"']+)["']/);
    const unitKey = (unitMatch?.[1] ?? "s").trim().replace(/μ/g, "µ").toLowerCase();
    const scale = TIME_SCALE_SEC[unitKey];
    const raw = Number(dtMatch[1]);
    if (!Number.isFinite(raw) || !scale) return null;
    planes.push({ idx: Number(tMatch[1]), sec: raw * scale });
  }
  if (planes.length === 0) return null;
  if (planes.length !== expectedFrames) return null;
  planes.sort((a, b) => a.idx - b.idx);
  const out = new Float64Array(expectedFrames);
  for (let i = 0; i < expectedFrames; i++) {
    if (planes[i].idx !== i) {
      throw new Error(`OME Plane DeltaT indices are incomplete or duplicated (expected TheT=${i}, got ${planes[i].idx}).`);
    }
    out[i] = planes[i].sec;
  }
  for (let i = 1; i < expectedFrames; i++) {
    if (!(out[i] > out[i - 1])) {
      throw new Error(
        `OME Plane DeltaT timestamps are not strictly increasing at frame ${i} (${out[i]} s ≤ ${out[i - 1]} s).`,
      );
    }
  }
  return out;
}

/**
 * Decode a 2D+T TIFF / OME-TIFF FRAP stack into `{ data, width, height, frames, timeSec, pixelSizeUm, warnings }`.
 */
export async function loadFrapTiffMovie(buffer, options = {}) {
  const ab = buffer instanceof ArrayBuffer ? buffer : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const description = await readTiffDescription(ab);
  const ome = parseOmeDescription(description);
  const ij = ome ? null : parseImagejDescription(description);
  const stack = await readTiffStack(ab, { rgb: "refuse" });

  // Validate 2D+T single-channel geometry for both OME-TIFF and ImageJ hyperstacks,
  // while permitting plain unlabelled ImageJ time-lapse stacks (`unlabelledStack: true`).
  if (ome) {
    if (ome.sizeC > 1) {
      throw new Error(`Multi-channel OME-TIFF (SizeC=${ome.sizeC}) is not supported; extract the FRAP fluorescence channel first.`);
    }
    if (ome.sizeZ > 1 && ome.sizeT > 1) {
      throw new Error(`4D OME-TIFF (SizeZ=${ome.sizeZ}, SizeT=${ome.sizeT}) is not supported; supply a single-plane 2D+T FRAP movie.`);
    }
    if (ome.sizeZ > 1 && ome.sizeT === 1) {
      throw new Error(`3D Z-stack OME-TIFF (SizeZ=${ome.sizeZ}, SizeT=1) has no time axis; supply a 2D+T time-lapse stack.`);
    }
  } else if (ij) {
    if (ij.sizeC > 1) {
      throw new Error(`Multi-channel ImageJ TIFF (channels=${ij.sizeC}) is not supported; extract the FRAP fluorescence channel first.`);
    }
    if (ij.sizeZ > 1 && ij.sizeT > 1) {
      throw new Error(`4D ImageJ hyperstack (slices=${ij.sizeZ}, frames=${ij.sizeT}) is not supported; supply a single-plane 2D+T FRAP movie.`);
    }
    if (ij.sizeZ > 1 && ij.sizeT === 1 && !ij.unlabelledStack) {
      throw new Error(`3D ImageJ Z-stack (slices=${ij.sizeZ}, frames=1) has no time axis; supply a 2D+T time-lapse stack.`);
    }
  }

  const nFrames = stack.pages;
  if (nFrames < 7) {
    throw new Error(`FRAP movie has only ${nFrames} frame(s); at least 7 frames are required.`);
  }

  const warnings = [];
  // Pixel size (µm) and anisotropy check
  let pixelSizeUm = null;
  let pixelAnisotropic = false;
  const overridePx = options.pixelSizeUm !== "" && options.pixelSizeUm != null ? Number(options.pixelSizeUm) : null;
  if (overridePx != null) {
    if (!Number.isFinite(overridePx) || overridePx <= 0) {
      throw new Error(`Pixel size override must be a positive number (got ${options.pixelSizeUm}).`);
    }
    pixelSizeUm = overridePx;
  } else if (ome?.pixelSize?.x && ome?.pixelSize?.y) {
    const dx = ome.pixelSize.x;
    const dy = ome.pixelSize.y;
    const ratio = Math.max(dx, dy) / Math.min(dx, dy);
    if (ratio > 1.05) {
      pixelAnisotropic = true;
      warnings.push(`Anisotropic pixel spacing (${dx.toFixed(4)} × ${dy.toFixed(4)} µm, ratio ${ratio.toFixed(2)}:1); Soumpasis circular-disk D will be suppressed.`);
    }
    pixelSizeUm = Math.sqrt(dx * dy);
  } else if (stack.pixelSize?.x && stack.pixelSize?.y) {
    const dx = stack.pixelSize.x;
    const dy = stack.pixelSize.y;
    const ratio = Math.max(dx, dy) / Math.min(dx, dy);
    if (ratio > 1.05) {
      pixelAnisotropic = true;
      warnings.push(`Anisotropic pixel spacing (${dx.toFixed(4)} × ${dy.toFixed(4)} µm, ratio ${ratio.toFixed(2)}:1); Soumpasis circular-disk D will be suppressed.`);
    }
    pixelSizeUm = Math.sqrt(dx * dy);
  } else if (ij?.pixelSize?.x) {
    if (ij.pixelSize.y) {
      const ratio = Math.max(ij.pixelSize.x, ij.pixelSize.y) / Math.min(ij.pixelSize.x, ij.pixelSize.y);
      if (ratio > 1.05) {
        pixelAnisotropic = true;
        warnings.push(`Anisotropic pixel spacing (${ij.pixelSize.x.toFixed(4)} × ${ij.pixelSize.y.toFixed(4)} µm, ratio ${ratio.toFixed(2)}:1); Soumpasis circular-disk D will be suppressed.`);
      }
      pixelSizeUm = Math.sqrt(ij.pixelSize.x * ij.pixelSize.y);
    } else {
      pixelSizeUm = ij.pixelSize.x;
    }
  }

  // Time axis (s)
  let timeSec = null;
  let timeSource = "unknown";
  const overrideDt = options.frameIntervalSec !== "" && options.frameIntervalSec != null ? Number(options.frameIntervalSec) : null;
  if (overrideDt != null) {
    if (!Number.isFinite(overrideDt) || overrideDt <= 0) {
      throw new Error(`Frame interval override must be a positive number (got ${options.frameIntervalSec}).`);
    }
    timeSec = Float64Array.from({ length: nFrames }, (_, i) => i * overrideDt);
    timeSource = "override";
  } else {
    const planeTimes = parseOmePlaneTimes(description, nFrames);
    if (planeTimes) {
      timeSec = planeTimes;
      timeSource = "ome_plane_delta_t";
    } else {
      const dt = ome?.frameInterval ?? stack.frameInterval ?? ij?.frameInterval ?? null;
      if (Number.isFinite(dt) && dt > 0) {
        timeSec = Float64Array.from({ length: nFrames }, (_, i) => i * dt);
        timeSource = ome?.frameInterval ? "ome_time_increment" : "imagej_finterval";
      } else {
        throw new Error(
          "TIFF does not record frame timestamps (OME Plane DeltaT, TimeIncrement, or ImageJ finterval); enter Frame interval Δt (s) in ROI & timing settings.",
        );
      }
    }
  }

  return {
    data: stack.data,
    width: stack.width,
    height: stack.height,
    frames: nFrames,
    timeSec,
    timeSource,
    pixelSizeUm,
    pixelAnisotropic,
    warnings,
  };
}

/**
 * Decode a single-page 2D integer ROI label mask TIFF.
 */
export async function loadRoiMaskTiff(buffer, expectedWidth, expectedHeight) {
  const ab = buffer instanceof ArrayBuffer ? buffer : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const stack = await readTiffStack(ab, { rgb: "refuse" });
  if (stack.pages !== 1) {
    throw new Error(`ROI label mask TIFF must be a single 2D image (got ${stack.pages} pages).`);
  }
  if (stack.width !== expectedWidth || stack.height !== expectedHeight) {
    throw new Error(
      `ROI label mask dimensions (${stack.width}×${stack.height}) do not match movie dimensions (${expectedWidth}×${expectedHeight}).`,
    );
  }
  const labels = new Uint16Array(stack.width * stack.height);
  for (let i = 0; i < labels.length; i++) {
    const v = stack.data[i];
    if (!Number.isFinite(v) || v < 0 || Math.abs(v - Math.round(v)) > 1e-6) {
      throw new Error("ROI label mask TIFF must contain non-negative integer labels.");
    }
    labels[i] = Math.round(v);
  }
  return labels;
}

/**
 * Inspect either a FRAP movie or CSV/TSV table quickly without running full model fits.
 */
export async function inspectFrapInput({ primaryName, primaryBuffer, params = {} }) {
  if (isTiffFileName(primaryName)) {
    const movie = await loadFrapTiffMovie(primaryBuffer, params);
    const dtMed = movie.frames >= 2 ? (movie.timeSec[movie.frames - 1] - movie.timeSec[0]) / (movie.frames - 1) : null;
    // Preview frame 0 as Uint8 grayscale thumbnail data for instant display
    return {
      sourceKind: "movie",
      width: movie.width,
      height: movie.height,
      frames: movie.frames,
      durationSec: movie.timeSec[movie.frames - 1] - movie.timeSec[0],
      meanIntervalSec: dtMed,
      pixelSizeUm: movie.pixelSizeUm,
      timeSource: movie.timeSource,
      warnings: movie.warnings,
      previewFrames: movie.data,
      timeSec: movie.timeSec,
    };
  }
  const parsed = parseFrapTable(new Uint8Array(primaryBuffer));
  return {
    sourceKind: "table",
    rowCount: parsed.rowCount,
    durationSec: parsed.timeSec[parsed.rowCount - 1] - parsed.timeSec[0],
    timeUnit: parsed.timeUnit,
    timeUnitExplicit: parsed.timeUnitExplicit,
    columns: parsed.columns,
    headers: parsed.headers,
    warnings: parsed.warnings,
    timeSec: parsed.timeSec,
    bleach: parsed.bleach,
    reference: parsed.reference,
    background: parsed.background,
  };
}

/**
 * Run complete FRAP analysis from raw file buffers + parameters.
 */
export async function analyzeFrapBuffers({ primaryName, primaryBuffer, maskBuffer = null, params = {} }) {
  if (isTiffFileName(primaryName)) {
    const movie = await loadFrapTiffMovie(primaryBuffer, params);
    let labelMask = null;
    const effectiveRoiMode = params.roiMode ?? (maskBuffer ? "mask" : "auto");
    if (effectiveRoiMode === "mask") {
      if (!maskBuffer) {
        throw new Error("ROI mode is set to Uploaded label mask, but no ROI mask TIFF is loaded.");
      }
      labelMask = await loadRoiMaskTiff(maskBuffer, movie.width, movie.height);
    }
    const result = analyzeFrapMovie(movie, {
      ...params,
      roiMode: effectiveRoiMode,
      labelMask,
    });
    result.warnings = [...new Set([...movie.warnings, ...result.warnings])];
    result.movieMeta = {
      width: movie.width,
      height: movie.height,
      frames: movie.frames,
      pixelSizeUm: movie.pixelSizeUm,
      timeSource: movie.timeSource,
    };
    const maskTiffBytes = result.bitmask
      ? writeTiffStack({
          width: movie.width,
          height: movie.height,
          data: result.bitmask,
          description:
            "FRAP Kinetics lossless ROI bitmask: bit 0 (1)=Bleach, bit 1 (2)=Reference, bit 2 (4)=Background; 3=Bleach and Reference overlap.",
        })
      : null;
    return { result, movieFrames: movie.data, maskTiffBytes };
  }

  const result = analyzeFrapTable(new Uint8Array(primaryBuffer), params);
  if (maskBuffer) {
    result.warnings = [
      ...result.warnings,
      "Uploaded ROI mask TIFF was ignored because the primary input is a tabular CSV/TSV curve.",
    ];
  }
  return { result, movieFrames: null, maskTiffBytes: null };
}
