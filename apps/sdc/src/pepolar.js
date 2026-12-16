// DOM-free steps of the clean-room B-spline PE-polar method (@neurodesk/pepolar, Apache-2.0):
// concatenating every b = 0 volume, building acquisition parameters, parsing progress lines,
// naming outputs, and recording provenance/sidecar metadata.
import { acqparamsText } from "@neurodesk/pepolar";
import { bidsStem } from "./pipeline.js";

/** Default coarse-to-fine resolution levels of dwi-pepolar. */
export const PEPOLAR_LEVELS = 7;
export const PEPOLAR_METHOD = "pepolar-bspline-clean-room";

/**
 * Concatenates every b <= 50 volume of image 1 followed by image 2 into one 4D Float32Array and
 * builds the matching file-voxel-axis acqparams text. Supports unequal TotalReadoutTime and odd
 * spatial dimensions directly (no padding required).
 * @param inputs [{ dims, b0s: Float32Array, used, sidecar }] image 1 first
 */
export function pepolarInput([first, second]) {
  const dims = first.dims.slice(0, 3);
  const voxels = dims[0] * dims[1] * dims[2];
  const frames = first.used + second.used;
  const data = new Float32Array(voxels * frames);
  data.set(first.b0s, 0);
  data.set(second.b0s, voxels * first.used);
  const acqparams = acqparamsText([first, second].map((input) => ({
    direction: input.sidecar.PhaseEncodingDirection,
    readout: Number(input.sidecar.TotalReadoutTime),
    volumes: input.used,
  })));
  return { data, dims: [...dims, frames], acqparams, frames: [first.used, second.used] };
}

/** Voxel-wise mean of `count` volumes starting at volume `start`. */
export function meanVolumes(data, voxels, start, count) {
  const out = new Float32Array(voxels);
  for (let t = start; t < start + count; t++) {
    const offset = t * voxels;
    for (let i = 0; i < voxels; i++) out[i] += data[offset + i];
  }
  for (let i = 0; i < voxels; i++) out[i] /= count;
  return out;
}

/** Parses a `level i/n: ...` log line from dwi-pepolar into { level, total, message, fraction }. */
export function parsePepolarProgress(line) {
  const match = /^level\s+(\d+)\/(\d+)\b/.exec(String(line ?? "").trim());
  if (!match) return null;
  const level = Number(match[1]);
  const total = Math.max(1, Number(match[2]));
  return {
    level,
    total,
    message: `B-spline PE-polar: level ${Math.min(level, total)} of ${total}`,
    fraction: Math.min((level - 1) / total, 0.99),
  };
}

/** Output filenames: field map, sidecar, QC images, B-spline coefficients, movement and acqparams. */
export function pepolarOutputNames(name1, name2) {
  const [stem1, stem2] = [bidsStem(name1), bidsStem(name2)];
  const other = stem2 === stem1 ? `${stem2}_rev` : stem2;
  return {
    field: `${stem1}_fieldmap.nii.gz`,
    sidecar: `${stem1}_fieldmap.json`,
    corrected1: `${stem1}_desc-pepolarQC_b0.nii.gz`,
    corrected2: `${other}_desc-pepolarQC_b0.nii.gz`,
    fieldcoef: `${stem1}_desc-pepolar_fieldcoef.nii.gz`,
    movpar: `${stem1}_desc-pepolar_movpar.txt`,
    acqparams: `${stem1}_desc-pepolar_acqparams.txt`,
  };
}

/** Automation provenance for one B-spline PE-polar run. */
export function pepolarProvenance({ reference, volumes, threads, phaseEncodingDirection, totalReadoutTime }) {
  return {
    method: PEPOLAR_METHOD,
    reference,
    volumes,
    threads,
    phaseEncodingDirection,
    totalReadoutTime,
  };
}

/** Field map JSON sidecar. */
export function pepolarSidecar({ image1, image2, phaseEncodingDirection, totalReadoutTime, volumes }) {
  return {
    Units: "Hz",
    Sources: [image1, image2],
    PhaseEncodingDirection: phaseEncodingDirection,
    TotalReadoutTime: totalReadoutTime,
    Description: `Susceptibility field from a reverse phase-encoding pair: dwi-pepolar (clean-room cubic B-spline and rigid-motion estimator following Andersson, Skare & Ashburner 2003, Apache-2.0) on ${volumes[0]} + ${volumes[1]} b = 0 volumes. Sign convention: corrected1(x) = image1(x + field * TotalReadoutTime * PE sign) * J.`,
  };
}
