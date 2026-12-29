import { analyzeTumorKinetics } from "@neurodesk/tumor-kinetics";
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

const MAX_SAMPLES = 128 * 1024 * 1024;
const GRID_TOL_MM = 1e-3;

const SCALAR_TYPES = Object.freeze({
  2: { method: "getUint8", bytes: 1, bigint: false },
  4: { method: "getInt16", bytes: 2, bigint: false },
  8: { method: "getInt32", bytes: 4, bigint: false },
  16: { method: "getFloat32", bytes: 4, bigint: false },
  64: { method: "getFloat64", bytes: 8, bigint: false },
  256: { method: "getInt8", bytes: 1, bigint: false },
  512: { method: "getUint16", bytes: 2, bigint: false },
  768: { method: "getUint32", bytes: 4, bigint: false },
  1024: { method: "getBigInt64", bytes: 8, bigint: true },
  1280: { method: "getBigUint64", bytes: 8, bigint: true },
});

function checkGeometry(hdr, byteLength, label) {
  const unitCode = hdr.xyztUnits & 7;
  if (unitCode > 3 || hdr.affineSource === "fallback") {
    throw new Error(`${label} requires a coded NIfTI affine (sform or qform) and valid spatial units (mm, µm, or m).`);
  }
  if (hdr.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(hdr.affine)) < 1e-12) {
    throw new Error(`${label} has an invalid or singular spatial transform.`);
  }
  const minDataOffset = hdr.version === 2 ? 544 : 352;
  const dataOffset = Math.trunc(hdr.voxOffset);
  if (
    !Number.isFinite(hdr.voxOffset) ||
    hdr.voxOffset !== dataOffset ||
    dataOffset < minDataOffset ||
    dataOffset >= byteLength
  ) {
    throw new Error(
      `${label} has invalid NIfTI vox_offset (${hdr.voxOffset}); expected >= ${minDataOffset} for single-file NIfTI-${hdr.version}.`
    );
  }
  return { hdr, dataOffset };
}

const SPATIAL_UNIT_MM = Object.freeze({ 1: 1000, 2: 1, 3: 0.001 });
const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function qformMatrixFromTransforms(t) {
  const b = t.quaternB ?? 0;
  const c = t.quaternC ?? 0;
  const d = t.quaternD ?? 0;
  const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
  const qfac = t.pixdim0 < 0 ? -1 : 1;
  const [px, py, pzRaw] = t.pixDims ?? [1, 1, 1];
  const pz = pzRaw * qfac;
  const r00 = a * a + b * b - c * c - d * d;
  const r01 = 2 * (b * c - a * d);
  const r02 = 2 * (b * d + a * c);
  const r10 = 2 * (b * c + a * d);
  const r11 = a * a + c * c - b * b - d * d;
  const r12 = 2 * (c * d - a * b);
  const r20 = 2 * (b * d - a * c);
  const r21 = 2 * (c * d + a * b);
  const r22 = a * a + d * d - b * b - c * c;
  return [
    [r00 * px, r01 * py, r02 * pz, t.qoffsetX ?? 0],
    [r10 * px, r11 * py, r12 * pz, t.qoffsetY ?? 0],
    [r20 * px, r21 * py, r22 * pz, t.qoffsetZ ?? 0],
  ];
}

function checkTransformAgreement(hdr, label) {
  const t = hdr.transforms;
  if (
    t &&
    t.sformCode > 0 &&
    t.qformCode > 0 &&
    Array.isArray(t.srowX) &&
    Array.isArray(t.srowY) &&
    Array.isArray(t.srowZ)
  ) {
    const unitScale = SPATIAL_UNIT_MM[hdr.xyztUnits & 7] ?? 1;
    const sMat = [t.srowX, t.srowY, t.srowZ];
    const qMat = qformMatrixFromTransforms(t);
    let maxDiff = 0;
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        maxDiff = Math.max(maxDiff, Math.abs((sMat[r][c] - qMat[r][c]) * unitScale));
      }
    }
    if (maxDiff > GRID_TOL_MM) {
      return {
        conflict: true,
        note: `${label} has sform/qform disagreement (${maxDiff.toFixed(3)} mm); using ${hdr.affineSource} and omitting the conflicting qform from exported maps.`,
      };
    }
  }
  return { conflict: false, note: null };
}

function assertSameGrid(refDims, refAffine, dims, affine, label) {
  if (refDims[0] !== dims[0] || refDims[1] !== dims[1] || refDims[2] !== dims[2]) {
    throw new Error(
      `${label} spatial dimensions [${dims.join("x")}] do not match baseline mask [${refDims.join("x")}].`
    );
  }
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const diff = Math.abs(refAffine[r][c] - affine[r][c]);
      if (diff > GRID_TOL_MM) {
        throw new Error(
          `${label} spatial affine differs from baseline mask by ${diff.toFixed(4)} mm (tolerance ${GRID_TOL_MM} mm).`
        );
      }
    }
  }
}

async function readMaskNiftiFile(file, label) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset } = checkGeometry(parseNiftiVolumeHeader(raw), raw.byteLength, label);

  const ndim = hdr.dims[0];
  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  const nz = ndim >= 3 ? hdr.dims[3] : 1;
  const nt = ndim >= 4 ? hdr.dims[4] : 1;

  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`${label} has invalid spatial dimensions [${hdr.dims.slice(1, 4).join(", ")}].`);
  }
  for (let d = 5; d <= ndim; d += 1) {
    if (hdr.dims[d] !== 1) {
      throw new Error(`${label} has unsupported higher NIfTI dimension dim[${d}]=${hdr.dims[d]}.`);
    }
  }

  const nVol = nx * ny * nz;
  const totalSamples = nVol * nt;
  if (totalSamples < 1 || totalSamples > MAX_SAMPLES) {
    throw new Error(`${label} (${nx}x${ny}x${nz}x${nt}) exceeds supported sample limit.`);
  }

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`${label} uses unsupported NIfTI scalar datatype code ${hdr.datatype}.`);
  }
  const neededBytes = dataOffset + totalSamples * type.bytes;
  if (neededBytes > raw.byteLength) {
    throw new Error(`${label} payload is truncated: expected ${neededBytes} bytes, got ${raw.byteLength}.`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;

  // Validate exact integer labels BEFORE choosing compact Uint8Array or Uint16Array storage
  const frames = [];
  for (let t = 0; t < nt; t += 1) {
    const baseOff = t * nVol;
    let maxVal = 0;
    let needs16 = false;
    for (let i = 0; i < nVol; i += 1) {
      const sample = view[type.method](dataOffset + (baseOff + i) * type.bytes, hdr.littleEndian);
      const val = (type.bigint ? Number(sample) : sample) * slope + inter;
      if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || val > 65535) {
        throw new Error(
          `${label} frame ${t} contains non-integer or out-of-range label (${val}); exact integer labels (0–65535) are required.`
        );
      }
      if (val > maxVal) maxVal = val;
      if (val > 255) needs16 = true;
    }
    const buf = needs16 ? new Uint16Array(nVol) : new Uint8Array(nVol);
    for (let i = 0; i < nVol; i += 1) {
      const sample = view[type.method](dataOffset + (baseOff + i) * type.bytes, hdr.littleEndian);
      buf[i] = (type.bigint ? Number(sample) : sample) * slope + inter;
    }
    frames.push(buf);
  }

  const txCheck = checkTransformAgreement(hdr, label);
  const cleanTransforms =
    txCheck.conflict && hdr.affineSource === "sform"
      ? { ...hdr.transforms, qformCode: 0 }
      : hdr.transforms;
  return {
    dims: [nx, ny, nz],
    nt,
    affine: hdr.affine,
    transforms: cleanTransforms,
    version: hdr.version,
    transformNote: txCheck.note,
    unitNote: (hdr.xyztUnits & 7) === 0 ? `${label}: spatial units unspecified (xyzt_units=0); assumed millimetres.` : null,
    frames,
  };
}

/**
 * Pick the 0-based axial plane with the largest non-zero lesion change area.
 * Breaks ties deterministically by closeness to the mid-slice (then lower index),
 * and falls back to `Math.floor(nz / 2)` if the change map is completely empty.
 */
export function selectPeakChangeSlice(changeMap, dims) {
  const [nx, ny, nz] = dims;
  if (!Number.isInteger(nz) || nz <= 1) return 0;
  const mid = Math.floor(nz / 2);
  const plane = nx * ny;
  if (!(plane > 0) || !changeMap || changeMap.length < plane * nz) return mid;
  let bestSlice = mid;
  let bestCount = 0;
  for (let z = 0; z < nz; z += 1) {
    const off = z * plane;
    let count = 0;
    for (let i = 0; i < plane; i += 1) {
      if (changeMap[off + i] > 0) count += 1;
    }
    if (
      count > bestCount ||
      (count > 0 &&
        count === bestCount &&
        (Math.abs(z - mid) < Math.abs(bestSlice - mid) ||
          (Math.abs(z - mid) === Math.abs(bestSlice - mid) && z < bestSlice)))
    ) {
      bestCount = count;
      bestSlice = z;
    }
  }
  return bestCount > 0 ? bestSlice : mid;
}

/**
 * Normalize a 3D anatomical scalar volume into a 0–255 Uint8Array grayscale underlay
 * using robust p2–p98 percentile windowing (over positive voxels for non-negative MRI
 * volumes so skull-stripped air zeros do not crush brain contrast, or over all finite
 * voxels when negative intensities are present). Handles constant, empty, and non-finite inputs.
 */
export function normalizeBackgroundToUint8(values) {
  const n = values.length;
  const out = new Uint8Array(n);
  if (n === 0) return out;
  let min = Infinity;
  let max = -Infinity;
  let hasNegative = false;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    if (v < 0) hasNegative = true;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return out;
  }
  const usePositiveOnly = !hasNegative;
  const stride = Math.max(1, Math.floor(n / 131072));
  let sample = [];
  for (let i = 0; i < n; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (usePositiveOnly && v <= 0) continue;
    sample.push(v);
  }
  if (usePositiveOnly && sample.length < 256 && stride > 1) {
    sample = [];
    for (let i = 0; i < n && sample.length < 65536; i += 1) {
      const v = values[i];
      if (Number.isFinite(v) && v > 0) sample.push(v);
    }
  }
  let lo = min;
  let hi = max;
  if (sample.length >= 2) {
    sample.sort((a, b) => a - b);
    const quantile = (q) => {
      const pos = (sample.length - 1) * q;
      const idx = Math.floor(pos);
      const next = Math.min(sample.length - 1, idx + 1);
      return sample[idx] + (sample[next] - sample[idx]) * (pos - idx);
    };
    const pLo = quantile(0.02);
    const pHi = quantile(0.98);
    if (pHi > pLo) {
      lo = pLo;
      hi = pHi;
    }
  }
  const span = hi - lo;
  if (!(span > 0)) return out;
  const invSpan = 255 / span;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const scaled = Math.round((v - lo) * invSpan);
    out[i] = scaled <= 0 ? 0 : scaled >= 255 ? 255 : scaled;
  }
  return out;
}

async function validateReferenceNifti(file, maskDims, maskAffine, expectedFrames) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset } = checkGeometry(parseNiftiVolumeHeader(raw), raw.byteLength, "Reference anatomy");
  const ndim = hdr.dims[0];
  const dims = [hdr.dims[1], hdr.dims[2], ndim >= 3 ? hdr.dims[3] : 1];
  const nt = ndim >= 4 ? hdr.dims[4] : 1;
  assertSameGrid(maskDims, maskAffine, dims, hdr.affine, "Reference anatomy");

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`Reference anatomy uses unsupported NIfTI datatype code ${hdr.datatype}.`);
  }
  const nVol = dims[0] * dims[1] * dims[2];
  const neededBytes = dataOffset + nVol * nt * type.bytes;
  if (neededBytes > raw.byteLength) {
    throw new Error(`Reference anatomy payload is truncated.`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;
  const frame0 = new Float32Array(nVol);
  for (let i = 0; i < nVol; i += 1) {
    const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
    frame0[i] = (type.bigint ? Number(sample) : sample) * slope + inter;
  }
  const background = normalizeBackgroundToUint8(frame0);
  const notes = [];
  if ((hdr.xyztUnits & 7) === 0) {
    notes.push("Reference anatomy: spatial units unspecified (xyzt_units=0); assumed millimetres.");
  }
  const tCheck = checkTransformAgreement(hdr, "Reference anatomy");
  if (tCheck.note) notes.push(tCheck.note);
  if (nt > 1 && nt !== expectedFrames) {
    notes.push(
      `4D reference anatomy has ${nt} frames while masks have ${expectedFrames} timepoints; spatial alignment verified on the common 3D grid.`
    );
  }
  return { notes, background };
}

function fmt(val, digits = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return Number(val).toFixed(digits);
}

function fmtSigned(val, digits = 1, suffix = "") {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${Number(val).toFixed(digits)}${suffix}`;
}

function optionalNumber(value, fallback) {
  if (typeof value === "string" && value.trim()) value = Number(value);
  return Number.isFinite(value) ? value : fallback;
}

export async function analyze(inputs, params = {}, reportProgress) {
  const maskFiles = Array.isArray(inputs?.masks) ? inputs.masks : inputs?.masks ? [inputs.masks] : [];
  if (maskFiles.length === 0) {
    throw new Error("Load a 4D longitudinal tumor mask NIfTI (or 2+ co-registered 3D masks).");
  }

  reportProgress?.(0.08, "Reading longitudinal tumor mask(s)");
  const ioNotes = [];
  let dims = null;
  let affine = null;
  let transforms = null;
  let version = 1;
  let allFrames = [];
  let visitSourceNames = [];

  if (maskFiles.length === 1) {
    const parsed = await readMaskNiftiFile(maskFiles[0], maskFiles[0].name || "Longitudinal mask");
    if (parsed.nt < 2) {
      throw new Error(
        `Single mask file has only ${parsed.nt} time frame; supply a 4D NIfTI with at least 2 timepoints or select 2+ ordered 3D masks.`
      );
    }
    dims = parsed.dims;
    affine = parsed.affine;
    transforms = parsed.transforms;
    version = parsed.version;
    if (parsed.transformNote) ioNotes.push(parsed.transformNote);
    if (parsed.unitNote) ioNotes.push(parsed.unitNote);
    allFrames = parsed.frames;
    const baseName = maskFiles[0].name || "mask_4d.nii.gz";
    visitSourceNames = allFrames.map((_, idx) => `${baseName} [t=${idx}]`);
  } else {
    const orderedMaskFiles = [...maskFiles].sort((a, b) =>
      NATURAL_COLLATOR.compare(a.name || "", b.name || "")
    );
    for (let i = 0; i < orderedMaskFiles.length; i += 1) {
      const f = orderedMaskFiles[i];
      const parsed = await readMaskNiftiFile(f, f.name || `Mask ${i + 1}`);
      if (parsed.nt !== 1) {
        throw new Error(
          `Multiple mask files must each be 3D volumes (got ${parsed.nt} frames in ${f.name || `file ${i + 1}`}).`
        );
      }
      if (i === 0) {
        dims = parsed.dims;
        affine = parsed.affine;
        transforms = parsed.transforms;
        version = parsed.version;
      } else {
        assertSameGrid(dims, affine, parsed.dims, parsed.affine, f.name || `Mask ${i + 1}`);
      }
      if (parsed.transformNote) ioNotes.push(parsed.transformNote);
      if (parsed.unitNote) ioNotes.push(parsed.unitNote);
      allFrames.push(parsed.frames[0]);
      visitSourceNames.push(f.name || `mask_${i + 1}.nii`);
    }
    ioNotes.push(`Ordered ${orderedMaskFiles.length} 3D mask files by numeric filename collation: ${visitSourceNames.join(" → ")}.`);
  }

  const refFiles = Array.isArray(inputs?.reference)
    ? inputs.reference
    : inputs?.reference
      ? [inputs.reference]
      : [];
  let refBackground = null;
  if (refFiles.length > 0) {
    reportProgress?.(0.25, "Validating reference anatomy grid");
    const ref = await validateReferenceNifti(refFiles[0], dims, affine, allFrames.length);
    ioNotes.push(...ref.notes);
    refBackground = ref.background;
  }

  const timepointsRaw = String(params.timepoints ?? "").trim();
  const timeUnit = String(params.timeUnit ?? "days").trim().toLowerCase() || "days";
  const targetLabels = String(params.targetLabels ?? "all").trim() || "all";
  const minMeasurableMm = optionalNumber(params.minMeasurableMm, 10);
  const maxTargets = optionalNumber(params.maxTargets, 5);

  if (!Number.isFinite(minMeasurableMm) || minMeasurableMm < 0) {
    throw new Error("Minimum measurable diameter must be a non-negative number.");
  }
  if (!Number.isInteger(maxTargets) || maxTargets < 1 || maxTargets > 5) {
    throw new Error("Max target lesions must be an integer between 1 and 5.");
  }

  reportProgress?.(0.45, "Computing longitudinal volumetry, response & growth kinetics");
  const res = analyzeTumorKinetics(allFrames, dims, affine, {
    timepoints: timepointsRaw,
    timeUnit,
    targetLabels,
    minMeasurableMm,
    maxTargets,
  });

  reportProgress?.(0.85, "Building tables and spatial change map");

  const { response, kinetics, spatial, geometry, compartments } = res;
  const firstVisit = response.visits[0];
  const lastVisit = response.visits[response.visits.length - 1];
  const expM = kinetics.models.exponential;
  const selModel = kinetics.modelSelection.selectedModel;

  // 1. Summary table
  const summaryRows = [
    ["Timepoints analyzed", String(response.visits.length), "visits", `Span ${fmt(kinetics.endpoint.totalDays, 1)} days (${res.timepoints.unit})`],
    ["Target labels", res.targetLabels.mode === "all" ? "All (>0)" : res.targetLabels.labels.join(", "), "label IDs", `Present labels: ${res.presentLabels.join(", ") || "none"}`],
    ["Baseline target-label volume", fmt(firstVisit.totalMaskVolumeMl, 3), "mL", `Tracked targets: ${response.baselineTargets.length} (${fmt(firstVisit.trackedTargetVolumeMl, 3)} mL); non-targets: ${response.baselineNonTargetCount}`],
    ["Final target-label volume", fmt(lastVisit.totalMaskVolumeMl, 3), "mL", `Net change ${fmtSigned(spatial.netVolumeChangeMl, 3, " mL")} (${fmtSigned(spatial.netVolumeChangePct, 1, "%")}); tracked targets: ${fmt(lastVisit.trackedTargetVolumeMl, 3)} mL`],
    [
      "1D Diameter (RECIST 1.1 / RANO-BM)",
      `${response.summary.recist1d.finalResponse} (best pre-PD: ${response.summary.recist1d.bestResponseBeforePd})`,
      "category",
      response.baselineMeasurable.recist1d
        ? `${fmt(firstVisit.sum1dMm, 2)} → ${fmt(lastVisit.sum1dMm, 2)} mm (nadir ${fmt(response.summary.recist1d.nadirMm, 2)} mm at d${response.summary.recist1d.nadirDay})`
        : response.summary.recist1d.finalResponse === "PD"
          ? "No measurable baseline target; PD from new lesion(s) or non-target progression"
          : "Not evaluable at baseline",
    ],
    [
      "2D Product (RANO 2.0 glioma-derived)",
      `${response.summary.rano2d.finalResponse} (best pre-PD: ${response.summary.rano2d.bestResponseBeforePd})`,
      "category",
      response.baselineMeasurable.rano2d
        ? `${fmt(firstVisit.sum2dMm2, 1)} → ${fmt(lastVisit.sum2dMm2, 1)} mm² (nadir ${fmt(response.summary.rano2d.nadirMm2, 1)} mm² at d${response.summary.rano2d.nadirDay})`
        : response.summary.rano2d.finalResponse === "PD"
          ? "No measurable baseline target; PD from new lesion(s) or non-target progression"
          : "Not evaluable at baseline",
    ],
    [
      "3D Volumetric (RANO 2.0 equiv., targets)",
      `${response.summary.volumetricTarget.finalResponse} (best pre-PD: ${response.summary.volumetricTarget.bestResponseBeforePd})`,
      "category",
      response.baselineMeasurable.recist1d
        ? `${fmt(firstVisit.trackedTargetVolumeMl, 3)} → ${fmt(lastVisit.trackedTargetVolumeMl, 3)} mL (total compartment: ${response.summary.volumetricTotal.finalResponse})`
        : `Total compartment: ${response.summary.volumetricTotal.finalResponse}`,
    ],
    [
      "Endpoint SGR / VDT",
      fmtSigned(kinetics.endpoint.sgrPctPerDay, 3, " %/d"),
      "%/day",
      kinetics.endpoint.halvingTimeDays !== null
        ? `Halving time ${fmt(kinetics.endpoint.halvingTimeDays, 1)} d (baseline → final)`
        : kinetics.endpoint.vdtDays !== null
          ? `Doubling time ${fmt(kinetics.endpoint.vdtDays, 1)} d (baseline → final)`
          : "Undefined / stable",
    ],
    [
      "Exponential NLS SGR / VDT",
      expM.eligible ? fmtSigned(expM.params.sgrPctPerDay, 3, " %/d") : "—",
      "%/day",
      expM.eligible
        ? `${expM.params.halvingTimeDays !== null ? `T½ ${fmt(expM.params.halvingTimeDays, 1)} d` : `VDT ${fmt(expM.params.vdtDays, 1)} d`}, R² ${fmt(expM.r2, 4)}${expM.identifiable ? "" : " (bound hit)"}`
        : expM.reason || "Not fitted",
    ],
    [
      "BIC-selected growth model",
      selModel ? selModel : "—",
      "model",
      kinetics.modelSelection.deltaBic !== null
        ? `ΔBIC vs ${kinetics.modelSelection.runnerUpModel}: ${fmt(kinetics.modelSelection.deltaBic, 2)}${kinetics.modelSelection.weakModelEvidence ? " (weak preference)" : ""}`
        : "Single eligible model",
    ],
    [
      "Spatial overlap (baseline → final)",
      `Dice ${fmt(spatial.dice, 3)} / Jaccard ${fmt(spatial.jaccard, 3)}`,
      "index",
      `Persistent ${fmt(spatial.persistentVolumeMl, 3)}, Expanded ${fmt(spatial.expandedVolumeMl, 3)}, Regressed ${fmt(spatial.regressedVolumeMl, 3)} mL`,
    ],
    [
      "3D centroid shift",
      fmt(spatial.centroidShiftMm, 2),
      "mm",
      `Grid ${geometry.shape.join("×")}, voxel ${fmt(geometry.voxelVolumeMm3, 3)} mm³, slice sep ${fmt(geometry.sliceSeparationMm, 2)} mm`,
    ],
  ];

  // 2. Per-visit trajectory table
  const visitColumns = [
    "Visit",
    "Source File",
    "Day",
    "Total Label Vol (mL)",
    "Tracked Target Vol (mL)",
    "1D Sum (mm)",
    "1D Cat",
    "2D Sum (mm²)",
    "2D Cat",
    "3D Target Cat",
    "New Lesions",
    "Interval SGR (%/d)",
  ];
  const visitRows = response.visits.map((v, idx) => {
    const iv = idx > 0 ? kinetics.intervals[idx - 1] : null;
    return [
      `V${idx + 1}`,
      visitSourceNames[idx] ?? `frame_${idx}`,
      fmt(v.day, 1),
      fmt(v.totalMaskVolumeMl, 3),
      fmt(v.trackedTargetVolumeMl, 3),
      fmt(v.sum1dMm, 2),
      v.recistCategory,
      fmt(v.sum2dMm2, 1),
      v.rano2dCategory,
      v.volTargetCategory,
      String(v.newLesions.count),
      iv ? fmtSigned(iv.sgrPctPerDay, 3) : "—",
    ];
  });

  // 3. Per-label compartments table
  const compColumns = ["Label ID", ...response.visits.map((v, i) => `V${i + 1} d${fmt(v.day, 0)} (mL)`), "Net Change (mL)"];
  const compRows = compartments.map((c) => [
    String(c.label),
    ...c.volumesMl.map((vol) => fmt(vol, 3)),
    fmtSigned(c.volumesMl[c.volumesMl.length - 1] - c.volumesMl[0], 3),
  ]);

  // 4. Growth models table
  const kinColumns = ["Model", "Status", "V0 (mL)", "Rate (/d)", "K (mL)", "RMSE (mL)", "R²", "BIC", "AICc"];
  const kinRows = ["exponential", "gompertz", "logistic"].map((name) => {
    const m = kinetics.models[name];
    if (!m.eligible) {
      return [name, "Skipped", "—", "—", "—", "—", "—", "—", "—"];
    }
    const rate = name === "gompertz" ? m.params.betaPerDay : m.params.ratePerDay;
    const K = name === "exponential" ? null : m.params.carryingCapacityMl;
    const status =
      m.identifiable
        ? name === selModel
          ? "Converged (BIC best)"
          : "Converged"
        : m.carryingCapacityUnbounded
          ? "K unbounded"
          : "Bound hit";
    return [
      name,
      status,
      fmt(m.params.v0Ml, 3),
      fmt(rate, 5),
      fmt(K, 2),
      fmt(m.rmse, 3),
      fmt(m.r2, 4),
      fmt(m.bic, 2),
      fmt(m.aicc, 2),
    ];
  });

  // Plots for analysis-workspace
  const plots = [
    {
      title: "Target Tumor Volume Across Visits (mL)",
      kind: "line",
      labels: response.visits.map((v) => `d${Math.round(v.day)}`),
      values: response.visits.map((v) => Number(v.totalMaskVolumeMl.toFixed(3))),
    },
    {
      title: "1D Target Diameter Sum Across Visits (mm)",
      kind: "bar",
      labels: response.visits.map((v) => `d${Math.round(v.day)}`),
      values: response.visits.map((v) => Number(v.sum1dMm.toFixed(2))),
    },
  ];

  const summaryTable = {
    ...table("Tumor Kinetics Summary", ["Metric", "Value", "Unit", "Notes"], summaryRows),
    plots,
  };
  const visitsTable = table("Longitudinal Visit Trajectory", visitColumns, visitRows);
  const compartmentsTable = table("Label Compartment Volumes", compColumns, compRows);
  const kineticsTable = table("Growth Kinetics Models (BIC Comparison)", kinColumns, kinRows);

  const outGrid = {
    dims,
    affine,
    transforms,
    version,
  };

  const changeMapResult = imageResult(
    "Longitudinal change map (1=Persistent, 2=Expanded, 3=Regressed)",
    outGrid,
    res.changeMap,
    true
  );
  changeMapResult.preview = {
    ...changeMapResult.preview,
    initial: selectPeakChangeSlice(res.changeMap, dims),
    labelPrefix: "Change map (1=Persistent, 2=Expanded, 3=Regressed)",
    ...(refBackground ? { background: refBackground, overlayAlpha: 0.65 } : {}),
  };
  const images = {
    change_map: changeMapResult,
  };

  const allWarnings = [...ioNotes, ...res.warnings];
  const headline = [
    `Target volume ${fmt(firstVisit.totalMaskVolumeMl, 2)} → ${fmt(lastVisit.totalMaskVolumeMl, 2)} mL (${fmtSigned(spatial.netVolumeChangePct, 1, "%")}) across ${response.visits.length} visits (${fmt(kinetics.endpoint.totalDays, 0)} d).`,
    `Mask-only categories: 1D ${response.summary.recist1d.finalResponse}, 2D ${response.summary.rano2d.finalResponse}, 3D ${response.summary.volumetricTarget.finalResponse}.`,
    expM.eligible
      ? `Exponential SGR ${fmtSigned(expM.params.sgrPctPerDay, 3, "%/d")}${selModel && selModel !== "exponential" ? `; BIC best: ${selModel}` : ""}.`
      : "",
    `Dice ${fmt(spatial.dice, 3)}, centroid shift ${fmt(spatial.centroidShiftMm, 2)} mm.`,
    ...allWarnings,
  ]
    .filter(Boolean)
    .join(" ");

  reportProgress?.(1, "Complete");
  return {
    tables: {
      metrics: summaryTable,
      visits: visitsTable,
      compartments: compartmentsTable,
      kinetics: kineticsTable,
    },
    images,
    plot: plots[0],
    details: {
      geometry: res.geometry,
      maskFileOrder: visitSourceNames,
      timepoints: res.timepoints,
      targetLabels: res.targetLabels,
      presentLabels: res.presentLabels,
      compartments: res.compartments,
      responseSummary: response.summary,
      baselineTargets: response.baselineTargets,
      baselineNonTargetCount: response.baselineNonTargetCount,
      kinetics: {
        nonMonotonic: kinetics.nonMonotonic,
        endpoint: kinetics.endpoint,
        modelSelection: kinetics.modelSelection,
        models: kinetics.models,
      },
      spatial,
      disclaimer: response.disclaimer,
      warnings: allWarnings,
    },
    note: headline,
  };
}
