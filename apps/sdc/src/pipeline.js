// DOM-free steps of the sdc workflow: pairing the inputs, choosing b = 0 volumes, averaging
// them and naming the outputs.
import { isReversePair, phaseEncoding } from "@neurodesk/sdc";
import { parseBidsName, readBidsDiffusion } from "@neurodesk/webapp-components/file-io/bids";

/** Volumes with a b-value at or below this count as b = 0, as in the options document. */
export const B0_MAX = 50;

/**
 * The two series of a reverse phase-encoding pair. Image 1 is the field's reference: the DWI
 * series (the one with a bval) when exactly one has a bval, otherwise the first by name.
 * The readout time is not checked here: pairReadout gives the sidebar box its starting value.
 * @param series [{ image: File, sidecar, bval: File|null }]
 */
export function selectPair(series, { ordered = false } = {}) {
  const candidates = series.filter((entry) => entry.sidecar?.PhaseEncodingDirection);
  const missing = series.filter((entry) => !entry.sidecar?.PhaseEncodingDirection).map((entry) => entry.image.name);
  if (candidates.length !== 2) {
    const without = missing.length ? ` ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no sidecar with PhaseEncodingDirection.` : "";
    throw new Error(`Choose two images with opposite phase-encoding directions, each with its JSON sidecar; this selection has ${candidates.length}.${without}`);
  }
  const [a, b] = ordered ? candidates : [...candidates].sort((x, y) => x.image.name.localeCompare(y.image.name));
  const subjects = new Set([a, b].map((entry) => parseBidsName(entry.image.name).entities.sub).filter(Boolean));
  if (subjects.size > 1) throw new Error("The images must belong to the same subject.");
  for (const entry of [a, b]) phaseEncoding(entry.sidecar.PhaseEncodingDirection);
  if (!isReversePair(a.sidecar.PhaseEncodingDirection, b.sidecar.PhaseEncodingDirection)) {
    throw new Error(`The images need opposite directions on one axis, not ${a.sidecar.PhaseEncodingDirection} and ${b.sidecar.PhaseEncodingDirection}.`);
  }
  return ordered || a.bval || !b.bval ? [a, b] : [b, a];
}

/** The readout box's starting value for one series: its sidecar's readout time, else DEFAULT_READOUT. */
export function seriesReadout(sidecar, dims) {
  const value = sidecarReadout(sidecar, dims);
  return value === null ? { value: DEFAULT_READOUT, source: "default" } : { value, source: "sidecar" };
}

/** The readout time (s) the sidebar box starts with when no sidecar gives one. It scales the field
 * in Hz; the corrected images, and a correction of the DWI series with the same value, do not
 * depend on it. */
export const DEFAULT_READOUT = 0.05;

const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * A sidecar's total readout time: TotalReadoutTime, else EffectiveEchoSpacing × (N_PE − 1) as
 * sdcflows computes it (and SyN-SDC does), else null.
 */
export function sidecarReadout(sidecar, dims) {
  if (positive(sidecar?.TotalReadoutTime)) return sidecar.TotalReadoutTime;
  const axis = "ijk".indexOf(String(sidecar?.PhaseEncodingDirection ?? "")[0]);
  const lines = dims?.[axis];
  // 12 significant digits: the box shows 0.0195, not 0.019499999999999997.
  if (positive(sidecar?.EffectiveEchoSpacing) && axis >= 0 && lines > 1) return Number((sidecar.EffectiveEchoSpacing * (lines - 1)).toPrecision(12));
  return null;
}

/**
 * The readout times of a loaded pair. `value` starts the sidebar box: the sidecars' readout time,
 * else DEFAULT_READOUT. `unequal` is true when both sidecars give one and they differ: PyHySCO
 * refuses that pair, and B-spline PE-polar uses each image's own value.
 * @returns {{ values: (number|null)[], value: number, source: "sidecar" | "default", unequal: boolean }}
 */
export function pairReadout(sidecars, dims) {
  const values = sidecars.map((sidecar) => sidecarReadout(sidecar, dims));
  const known = values.filter((value) => value !== null);
  return {
    values,
    value: known[0] ?? DEFAULT_READOUT,
    source: known.length ? "sidecar" : "default",
    unequal: known.length === 2 && known[0] !== known[1],
  };
}

/**
 * The readout time to run with, from the box's text. It keeps the starting value's source while
 * the user has not changed it, and is "entered" otherwise.
 * @param text the box's value
 * @param initial pairReadout's result
 */
export function chosenReadout(text, initial) {
  const trimmed = String(text ?? "").trim();
  const value = Number(trimmed);
  if (!trimmed || !positive(value)) throw new Error("Enter the total readout time as a positive number of seconds.");
  return { value, source: value === initial.value ? initial.source : "entered" };
}

/** One sentence for a field map sidecar's Description when the readout time is not the sidecars'. */
export function readoutNote(sources) {
  if (sources.includes("default")) return ` No sidecar gave TotalReadoutTime, so the default ${DEFAULT_READOUT} s was used; it scales the field in Hz but not the corrected images.`;
  if (sources.includes("entered")) return " TotalReadoutTime was entered in the app.";
  return "";
}

/** Give flat BIDS-named files their declared subject/session layout for the shared reader. */
export function bidsFile(file) {
  if (file.webkitRelativePath || file._webkitRelativePath) return file;
  const { entities, suffix } = parseBidsName(file.name);
  const datatype = { dwi: "dwi", epi: "fmap", T1w: "anat" }[suffix];
  if (!entities.sub || !datatype) return file;
  const copy = new File([file], file.name, { type: file.type, lastModified: file.lastModified });
  const directory = [`sub-${entities.sub}`, ...(entities.ses ? [`ses-${entities.ses}`] : []), datatype];
  Object.defineProperty(copy, "webkitRelativePath", { value: [...directory, file.name].join("/") });
  return copy;
}

/**
 * Select one reverse pair from the shared BIDS reader's IntendedFor associations. A pair of
 * associated fieldmaps takes precedence over the DWI; one fieldmap pairs with its DWI.
 * Returns null for a loose selection that the shared NIfTI/DICOM reader must read instead.
 */
export async function selectBidsPair(files) {
  const layout = files.map(bidsFile);
  const { runs } = await readBidsDiffusion(layout);
  if (!runs.length) return null;
  const paths = new Set();
  for (const file of layout) {
    const path = file.webkitRelativePath || file._webkitRelativePath || file.name;
    if (paths.has(path)) throw new Error(`Repeated BIDS input path ${path}; choose one dataset or pair.`);
    paths.add(path);
  }
  const subjects = new Set(runs.map((run) => `${run.root}\0${run.subject}`));
  if (subjects.size > 1) throw new Error("Choose images from one subject and dataset.");
  const candidates = new Map();
  for (const run of runs) {
    if (run.entities.sub && run.entities.sub !== run.subject) throw new Error("BIDS paths and image names must identify the same subject.");
    if (!run.fieldmaps.length) continue;
    for (const fieldmap of run.fieldmaps) {
      if (!fieldmap.path.startsWith(`sub-${run.subject}/`) || (fieldmap.entities.sub && fieldmap.entities.sub !== run.subject)) {
        throw new Error("IntendedFor fieldmaps and their DWI must belong to the same subject.");
      }
    }
    const entries = run.fieldmaps.map((fieldmap) => ({ image: fieldmap.file, sidecar: fieldmap.sidecar, bval: null, path: `${run.root}/${fieldmap.path}` }));
    if (entries.length === 1) entries.unshift({ image: run.dwi, sidecar: run.sidecar, bval: run.bval, path: `${run.root}/${run.path}` });
    if (entries.length !== 2) throw new Error("IntendedFor identifies more than one reverse pair; choose one pair explicitly.");
    const pair = selectPair(entries);
    candidates.set(pair.map((entry) => entry.path).sort().join("\0"), pair);
  }
  if (candidates.size > 1) throw new Error("IntendedFor identifies more than one reverse pair; choose one pair explicitly.");
  if (candidates.size === 1) return candidates.values().next().value;
  if (runs.length === 2) return selectPair(runs.map((run) => ({ image: run.dwi, sidecar: run.sidecar, bval: run.bval })));
  if (files.some((file) => file.webkitRelativePath || file._webkitRelativePath)) {
    throw new Error("No unambiguous reverse pair: fieldmaps need IntendedFor naming their DWI.");
  }
  return null;
}

/** The indices of the b = 0 volumes: those with b ≤ B0_MAX, or every volume without a bval. */
export function b0Frames(bvalText, frames) {
  if (bvalText == null) return Array.from({ length: frames }, (_, k) => k);
  const values = bvalText.trim().split(/\s+/).filter(Boolean).map(Number);
  if (values.length !== frames || values.some((v) => !Number.isFinite(v))) {
    throw new Error(`The bval has ${values.length} values for ${frames} volumes.`);
  }
  const keep = values.flatMap((v, k) => (v <= B0_MAX ? [k] : []));
  if (!keep.length) throw new Error(`The series has no volume with b ≤ ${B0_MAX}.`);
  return keep;
}

/** The voxel-wise mean of the chosen volumes, as Float64, summed in volume order. */
export function meanFrames(data, voxels, frames) {
  const out = new Float64Array(voxels);
  for (const frame of frames) {
    const offset = frame * voxels;
    for (let i = 0; i < voxels; i++) out[i] += data[offset + i];
  }
  for (let i = 0; i < voxels; i++) out[i] /= frames.length;
  return out;
}

/** The lengths of the affine's first three columns: the voxel size nibabel gives PyHySCO. */
export function voxelSizes(affine) {
  return [0, 1, 2].map((j) => Math.hypot(affine[0][j], affine[1][j], affine[2][j]));
}

/**
 * Largest physical distance (mm) across the 8 volume corners and largest axis angle difference
 * (degrees) between two affines on the same matrix size.
 */
export function affineMismatch(dims, affine1, affine2) {
  const world = (a, [i, j, k]) => [
    a[0][0] * i + a[0][1] * j + a[0][2] * k + a[0][3],
    a[1][0] * i + a[1][1] * j + a[1][2] * k + a[1][3],
    a[2][0] * i + a[2][1] * j + a[2][2] * k + a[2][3],
  ];
  let maxCornerMm = 0;
  for (const i of [0, Math.max(0, dims[0] - 1)]) {
    for (const j of [0, Math.max(0, dims[1] - 1)]) {
      for (const k of [0, Math.max(0, dims[2] - 1)]) {
        const p = world(affine1, [i, j, k]);
        const q = world(affine2, [i, j, k]);
        const distance = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
        if (distance > maxCornerMm) maxCornerMm = distance;
      }
    }
  }
  let maxAngleDeg = 0;
  for (let axis = 0; axis < 3; axis++) {
    const n1 = Math.hypot(affine1[0][axis], affine1[1][axis], affine1[2][axis]);
    const n2 = Math.hypot(affine2[0][axis], affine2[1][axis], affine2[2][axis]);
    if (n1 > 0 && n2 > 0) {
      const dot = (affine1[0][axis] * affine2[0][axis] + affine1[1][axis] * affine2[1][axis] + affine1[2][axis] * affine2[2][axis]) / (n1 * n2);
      const angle = (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI;
      if (angle > maxAngleDeg) maxAngleDeg = angle;
    }
  }
  return { maxCornerMm, maxAngleDeg };
}

const formatDistanceMm = (mm) => (mm >= 0.1 ? mm.toFixed(1) : mm >= 0.01 ? mm.toFixed(2) : mm > 0 ? mm.toFixed(3) : "0");

/** Human-readable explanation when two pair images do not share one spatial grid. */
export function describeGridMismatch(first, second) {
  if (first.dims.join() !== second.dims.join()) {
    return `The images have different dimensions (${first.dims.join("×")} and ${second.dims.join("×")}); resample one onto the other's grid first.`;
  }
  const { maxCornerMm, maxAngleDeg } = affineMismatch(first.dims, first.affine, second.affine);
  const parts = [];
  if (maxAngleDeg >= 0.05) parts.push(`${maxAngleDeg.toFixed(1)}° orientation offset`);
  parts.push(`up to ${formatDistanceMm(maxCornerMm)} mm at the grid corners`);
  return `The images share matrix size (${first.dims.join("×")}) but their affines differ (${parts.join(", ")}); resample one onto the other's grid first.`;
}

/** BIDS stem of an image name, without its suffix and any desc entity. */
export function bidsStem(fileName) {
  const base = fileName.replace(/\.nii(\.gz)?$/i, "");
  const match = base.match(/^(.*)_([A-Za-z0-9]+)$/);
  const stem = match ? match[1] : base;
  return stem.split("_").filter((entity) => !entity.startsWith("desc-")).join("_");
}

/** Output names: the field map and the two quality-control images. */
export function outputNames(name1, name2) {
  const [stem1, stem2] = [bidsStem(name1), bidsStem(name2)];
  return {
    field: `${stem1}_fieldmap.nii.gz`,
    sidecar: `${stem1}_fieldmap.json`,
    corrected1: `${stem1}_desc-pyhyscoQC_b0.nii.gz`,
    corrected2: `${stem2 === stem1 ? `${stem2}_rev` : stem2}_desc-pyhyscoQC_b0.nii.gz`,
  };
}

/** The backend that made the field, as the worker reports it: the adapter on WebGPU, the GPU error when `auto` fell back to the CPU. */
export function fieldExecution({ backend, adapter, gpuError }) {
  const execution = { backend };
  if (adapter) execution.adapter = adapter;
  if (gpuError) execution.gpuError = gpuError;
  return execution;
}

/** The automation report's provenance for one field estimate. */
export function fieldProvenance({ iterations, reference, phaseEncodingDirection, totalReadoutTime, totalReadoutTimeSource, execution }) {
  return { method: "pyhysco-0.0.4-port", alpha: 300, beta: 1e-4, maxIterations: 50, iterations, reference, phaseEncodingDirection, totalReadoutTime, totalReadoutTimeSource, execution };
}

/** The field map's sidecar. */
export function fieldSidecar({ image1, image2, phaseEncodingDirection, totalReadoutTime, totalReadoutTimeSource, iterations, execution }) {
  return {
    Units: "Hz",
    Sources: [image1, image2],
    PhaseEncodingDirection: phaseEncodingDirection,
    TotalReadoutTime: totalReadoutTime,
    TotalReadoutTimeSource: totalReadoutTimeSource,
    Execution: execution,
    Description: `Susceptibility field from a reverse phase-encoding pair: PyHySCO 0.0.4 defaults (sdc app port), ${iterations} Gauss-Newton iterations. Sign as FSL topup: image 1 corrected is image1(x + field * TotalReadoutTime * PE sign) voxels.${readoutNote([totalReadoutTimeSource])}`,
  };
}
