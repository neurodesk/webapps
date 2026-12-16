// DOM-free steps of the topup method (packages/topup, a Rust port of FSL topup under the FSL
// licence): the 4D input and its acqparams, the progress through b02b0's levels, the output
// names, the provenance and the sidecar.
import { acqparamsText, cropVolumes, evenPadding, padVolumes } from "@neurodesk/topup";
import { bidsStem } from "./pipeline.js";

/** Resolution levels of b02b0.cnf, the configuration the app runs. */
export const TOPUP_LEVELS = 9;
/** TotalReadoutTime (s) when neither sidecar gives one. It scales the field in Hz; the corrected
 * images, and the correction of the DWI series with the same value, do not depend on it. */
export const DEFAULT_READOUT = 0.05;
export const TOPUP_METHOD = "topup-rs-2203.5-port";

const volumeCount = (dims) => dims[0] * dims[1] * dims[2];

const validReadout = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * Each input's TotalReadoutTime and where it came from: its sidecar; else the other input's
 * (the two series of a pair normally share it, and one value keeps their displacements
 * consistent); else DEFAULT_READOUT.
 * @returns [{ readout, source: "sidecar" | "other series" | "default" }] in input order
 */
export function readoutTimes(inputs) {
  const given = inputs.map((input) => input.sidecar?.TotalReadoutTime);
  const known = given.find(validReadout);
  return given.map((value) => {
    if (validReadout(value)) return { readout: value, source: "sidecar" };
    return known === undefined ? { readout: DEFAULT_READOUT, source: "default" } : { readout: known, source: "other series" };
  });
}

/**
 * topup's input: every b ≤ 50 volume of image 1, then of image 2, padded to even dimensions, and
 * its acqparams. Unequal TotalReadoutTime is allowed (topup models each volume's own), and a
 * missing one is filled in by readoutTimes.
 * @param inputs [{ dims, b0s: Float32Array, used, sidecar }] image 1 first
 */
export function topupInput([first, second]) {
  const dims = first.dims.slice(0, 3);
  const voxels = volumeCount(dims);
  const frames = first.used + second.used;
  const data = new Float32Array(voxels * frames);
  data.set(first.b0s, 0);
  data.set(second.b0s, voxels * first.used);
  const pad = evenPadding(dims);
  const padded = dims.map((n, a) => n + pad[a]);
  const readouts = readoutTimes([first, second]);
  const acqparams = acqparamsText([first, second].map((input, k) => ({
    direction: input.sidecar.PhaseEncodingDirection,
    readout: readouts[k].readout,
    volumes: input.used,
  })));
  return { data: padVolumes(data, dims, frames, pad), dims: [...padded, frames], pad, acqparams, frames: [first.used, second.used], readouts };
}

/** Removes the padding from `frames` volumes of topup's output grid. */
export function cropOutput(data, input, frames) {
  const dims = input.dims.slice(0, 3).map((n, a) => n - input.pad[a]);
  return cropVolumes(data, input.dims, dims, frames);
}

/** The voxel-wise mean of `count` volumes starting at volume `start`. */
export function meanVolumes(data, voxels, start, count) {
  const out = new Float32Array(voxels);
  for (let t = start; t < start + count; t++) {
    const offset = t * voxels;
    for (let i = 0; i < voxels; i++) out[i] += data[offset + i];
  }
  for (let i = 0; i < voxels; i++) out[i] /= count;
  return out;
}

/** Progress after `levels` finished resolution levels, as { message, fraction }. */
export function topupProgress(levels) {
  const level = Math.min(levels + 1, TOPUP_LEVELS);
  return { message: `topup: resolution level ${level} of ${TOPUP_LEVELS}`, fraction: Math.min(levels / TOPUP_LEVELS, 0.99) };
}

/** Output names: the field, its sidecar, the QC images and topup's own files. */
export function topupOutputNames(name1, name2) {
  const [stem1, stem2] = [bidsStem(name1), bidsStem(name2)];
  const other = stem2 === stem1 ? `${stem2}_rev` : stem2;
  return {
    field: `${stem1}_fieldmap.nii.gz`,
    sidecar: `${stem1}_fieldmap.json`,
    corrected1: `${stem1}_desc-topupQC_b0.nii.gz`,
    corrected2: `${other}_desc-topupQC_b0.nii.gz`,
    fieldcoef: `${stem1}_desc-topup_fieldcoef.nii.gz`,
    movpar: `${stem1}_desc-topup_movpar.txt`,
    acqparams: `${stem1}_desc-topup_acqparams.txt`,
  };
}

/** The automation report's provenance for one topup run. */
export function topupProvenance({ reference, volumes, pad, threads, phaseEncodingDirection, readouts }) {
  return {
    method: TOPUP_METHOD,
    config: "b02b0.cnf",
    licence: "FSL licence (non-commercial use only)",
    reference,
    volumes,
    padding: pad,
    threads,
    phaseEncodingDirection,
    totalReadoutTime: readouts[0].readout,
    totalReadoutTimes: readouts.map((r) => r.readout),
    totalReadoutTimeSources: readouts.map((r) => r.source),
  };
}

/** The field map's sidecar. */
export function topupSidecar({ image1, image2, phaseEncodingDirection, readouts, volumes, pad }) {
  const padded = pad.some(Boolean)
    ? ` The input was padded at the end of axes ${pad.map((p, a) => (p ? "ijk"[a] : "")).join("")} by repeating the last slice (b02b0 subsamples by 2); the fieldcoef file refers to the padded grid.`
    : "";
  const assumed = readouts.some((r) => r.source !== "sidecar")
    ? ` TotalReadoutTime was missing from ${readouts.map((r, k) => (r.source === "sidecar" ? "" : `image ${k + 1}`)).filter(Boolean).join(" and ")}'s sidecar; ${readouts.some((r) => r.source === "default") ? `the default ${DEFAULT_READOUT} s` : "the other series' value"} was used, which scales the field in Hz but not the corrected images.`
    : "";
  return {
    Units: "Hz",
    Sources: [image1, image2],
    PhaseEncodingDirection: phaseEncodingDirection,
    TotalReadoutTime: readouts[0].readout,
    TotalReadoutTimeSource: readouts[0].source,
    Description: `Susceptibility field from a reverse phase-encoding pair: topup-rs (Rust port of FSL topup 2203.5, FSL licence, non-commercial use only) with b02b0.cnf on ${volumes[0]} + ${volumes[1]} b = 0 volumes, movement estimated. Sign as FSL topup: image 1 corrected is image1(x + field * TotalReadoutTime * PE sign) voxels.${padded}${assumed}`,
  };
}
