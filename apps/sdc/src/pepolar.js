// DOM-free steps of the clean-room B-spline PE-polar method (@neurodesk/pepolar, Apache-2.0):
// pairing each input's b = 0 mean into a two-volume 4D stack (the benchmarked configuration),
// building acquisition parameters, parsing progress lines, naming outputs, and recording metadata.
import { acqparamsText } from "@neurodesk/pepolar";
import { bidsStem, readoutNote } from "./pipeline.js";

export const PEPOLAR_METHOD = "pepolar-bspline-clean-room";

/**
 * Pairs image 1's b <= 50 mean followed by image 2's b <= 50 mean into one 2-volume 4D Float32Array
 * and builds the matching file-voxel-axis acqparams text. Supports unequal TotalReadoutTime,
 * 6-DOF head movement between the two images, and odd spatial dimensions directly.
 * @param inputs [{ dims, mean: Float64Array, used, sidecar }] image 1 first
 * @param readouts [{ readout, source }] each image's readout time (s) and where it came from
 */
export function pepolarInput([first, second], readouts) {
  const dims = first.dims.slice(0, 3);
  const voxels = dims[0] * dims[1] * dims[2];
  const data = new Float32Array(voxels * 2);
  data.set(first.mean, 0);
  data.set(second.mean, voxels);
  const acqparams = acqparamsText([first, second].map((input, k) => ({
    direction: input.sidecar.PhaseEncodingDirection,
    readout: readouts[k].readout,
    volumes: 1,
  })));
  return { data, dims: [...dims, 2], acqparams, averaged: [first.used, second.used], readouts };
}

/** Parses a `level i/n: knots ...` start line from dwi-pepolar into { level, total, message, fraction }. */
export function parsePepolarProgress(line) {
  const match = /^level\s+(\d+)\/(\d+):\s+knots\b/.exec(String(line ?? "").trim());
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
export function pepolarProvenance({ reference, averaged, threads, phaseEncodingDirection, readouts }) {
  return {
    method: PEPOLAR_METHOD,
    reference,
    averaged,
    threads,
    phaseEncodingDirection,
    totalReadoutTime: readouts[0].readout,
    totalReadoutTimes: readouts.map((r) => r.readout),
    totalReadoutTimeSources: readouts.map((r) => r.source),
  };
}

/** Field map JSON sidecar. */
export function pepolarSidecar({ image1, image2, phaseEncodingDirection, readouts, averaged }) {
  return {
    Units: "Hz",
    Sources: [image1, image2],
    PhaseEncodingDirection: phaseEncodingDirection,
    TotalReadoutTime: readouts[0].readout,
    TotalReadoutTimeSource: readouts[0].source,
    Description: `Susceptibility field from a reverse phase-encoding b = 0 mean pair (averaged from ${averaged[0]} and ${averaged[1]} b <= 50 volumes): dwi-pepolar (clean-room cubic B-spline and rigid-motion estimator following Andersson, Skare & Ashburner 2003, Apache-2.0). Sign convention: corrected1(x) = image1(x + field * TotalReadoutTime * PE sign) * J.${readoutNote(readouts.map((r) => r.source))}`,
  };
}
