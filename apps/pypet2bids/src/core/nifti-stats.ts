/**
 * PET NIfTI-1 summary, Time-Activity Curve (TAC) computation, and privacy header
 * text scrubbing, delegating NIfTI parsing to the shared
 * `@neurodesk/webapp-components/file-io/nifti` utilities.
 */

import { gunzipSync, gzipSync } from "fflate";
import {
  clearNiftiText,
  isGzipped,
  readNiftiFrames,
} from "@neurodesk/webapp-components/file-io/nifti";

export interface NiftiSummary {
  dims: [number, number, number, number];
  ndims: number;
  zooms: [number, number, number, number];
  datatype: number;
  bitpix: number;
  qformCode: number;
  sformCode: number;
  sclSlope: number;
  sclInter: number;
  xyztUnits: number;
  affine: number[][];
  min: number;
  max: number;
  mean: number;
  std: number;
  frames: FrameActivitySummary[];
}

export interface FrameActivitySummary {
  frameIndex: number;
  /** `null` when sidecar timing is absent (never invented). */
  startSec: number | null;
  /** `null` when sidecar timing is absent (never invented). */
  durationSec: number | null;
  /** Mid-frame time in seconds when timing is known, else frame index for plotting. */
  midSec: number | null;
  meanActivity: number;
  positiveMean: number;
  maxActivity: number;
  p95Activity: number;
}

export interface DecodedNiftiVolume {
  dims: [number, number, number, number];
  ndims: number;
  zooms: [number, number, number, number];
  datatype: number;
  bitpix: number;
  qformCode: number;
  sformCode: number;
  sclSlope: number;
  sclInter: number;
  xyztUnits: number;
  affine: number[][];
  voxels: Float32Array;
}

function maybeGunzip(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  if (isGzipped(copy)) {
    return gunzipSync(copy);
  }
  return copy;
}

/**
 * Decode a `.nii` or `.nii.gz` volume using the repository's shared `readNiftiFrames`.
 */
export function readNiftiVoxels(bytes: Uint8Array): {
  header: Omit<DecodedNiftiVolume, "voxels">;
  voxels: Float32Array;
} {
  const raw = maybeGunzip(bytes);
  const { data, header, dims, frames } = readNiftiFrames(raw, Float32Array);
  const ndims = header.dims[0];

  return {
    header: {
      dims: [dims[0], dims[1], dims[2], frames],
      ndims,
      zooms: [
        Math.abs(header.voxelSize[0]),
        Math.abs(header.voxelSize[1]),
        Math.abs(header.voxelSize[2]),
        header.pixDims[4] ?? 0,
      ],
      datatype: header.datatype,
      bitpix: header.bitpix,
      qformCode: header.qformCode,
      sformCode: header.sformCode,
      sclSlope: header.sclSlope,
      sclInter: header.sclInter,
      xyztUnits: header.xyztUnits,
      affine: header.affine.map((row) => Array.from(row)),
    },
    voxels: data,
  };
}

/**
 * Remove NIfTI-1 free-text fields (`descrip`, `aux_file`, `db_name`, `intent_name`)
 * and extensions via the shared `clearNiftiText` helper, preserving gzip compression.
 */
export function scrubNiftiBytes(bytes: Uint8Array): Uint8Array {
  const compressed = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const raw = compressed ? gunzipSync(bytes) : bytes;
  const scrubbed = clearNiftiText(raw);
  return compressed ? gzipSync(scrubbed, { level: 6 }) : scrubbed;
}

/**
 * Compute volume dimensions, affine, intensity statistics, and per-frame
 * Time-Activity Curve (TAC) summary from an already-decoded NIfTI volume.
 */
export function summarizeDecodedPetNifti(
  decoded: { header: Omit<DecodedNiftiVolume, "voxels">; voxels: Float32Array },
  sidecar?: Record<string, unknown> | null,
): NiftiSummary {
  const { header, voxels } = decoded;
  const [nx, ny, nz, nt] = header.dims;
  const volSize = nx * ny * nz;

  const starts = Array.isArray(sidecar?.FrameTimesStart)
    ? (sidecar.FrameTimesStart as unknown[]).map((v) =>
        typeof v === "number" && Number.isFinite(v) ? v : Number.NaN,
      )
    : [];
  const durations = Array.isArray(sidecar?.FrameDuration)
    ? (sidecar.FrameDuration as unknown[]).map((v) =>
        typeof v === "number" && Number.isFinite(v) ? v : Number.NaN,
      )
    : [];

  let globalMin = Infinity;
  let globalMax = -Infinity;
  let sum = 0;
  let sumSq = 0;
  let finiteCount = 0;

  const frames: FrameActivitySummary[] = [];

  for (let t = 0; t < nt; t += 1) {
    const base = t * volSize;
    let fSum = 0;
    let fFiniteCount = 0;
    let fPosSum = 0;
    let fPosCount = 0;
    let fMax = -Infinity;

    const stride = Math.max(1, Math.floor(volSize / 65536));
    const sample: number[] = [];

    for (let i = 0; i < volSize; i += 1) {
      const v = voxels[base + i];
      if (!Number.isFinite(v)) continue;
      if (v < globalMin) globalMin = v;
      if (v > globalMax) globalMax = v;
      sum += v;
      sumSq += v * v;
      finiteCount += 1;

      fSum += v;
      fFiniteCount += 1;
      if (v > 0) {
        fPosSum += v;
        fPosCount += 1;
      }
      if (v > fMax) fMax = v;
      if (i % stride === 0) sample.push(v);
    }

    sample.sort((a, b) => a - b);
    const p95 =
      sample.length > 0
        ? sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.95))]
        : 0;

    const startSec = Number.isFinite(starts[t]) ? starts[t] : null;
    const durationSec = Number.isFinite(durations[t]) ? durations[t] : null;
    const midSec =
      startSec !== null && durationSec !== null
        ? startSec + durationSec / 2
        : startSec;

    frames.push({
      frameIndex: t,
      startSec,
      durationSec,
      midSec,
      meanActivity: fFiniteCount > 0 ? fSum / fFiniteCount : 0,
      positiveMean: fPosCount > 0 ? fPosSum / fPosCount : 0,
      maxActivity: Number.isFinite(fMax) ? fMax : 0,
      p95Activity: p95,
    });
  }

  const mean = finiteCount > 0 ? sum / finiteCount : 0;
  const variance =
    finiteCount > 0 ? Math.max(0, sumSq / finiteCount - mean * mean) : 0;

  return {
    ...header,
    min: Number.isFinite(globalMin) ? globalMin : 0,
    max: Number.isFinite(globalMax) ? globalMax : 0,
    mean,
    std: Math.sqrt(variance),
    frames,
  };
}

/**
 * Convenience wrapper decoding bytes once and summarizing.
 */
export function summarizePetNifti(
  bytes: Uint8Array,
  sidecar?: Record<string, unknown> | null,
): NiftiSummary {
  return summarizeDecodedPetNifti(readNiftiVoxels(bytes), sidecar);
}
