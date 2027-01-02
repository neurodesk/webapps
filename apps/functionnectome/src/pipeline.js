// End-to-end Functionnectome NIfTI pipeline (pure JS, runs in Web Worker and Node tests).
// Supports 3D and 4D MNI-space NIfTI inputs, built-in Schaefer-100 x ENIGMA Symmetric prior
// or custom Functionnectome regionwise HDF5 prior, optional WM output mask, frame-by-frame
// streaming, and exact float32 NIfTI + TSV summary outputs.

import {
  decodeNiftiBuffer,
  parseNiftiHeader,
  readNiftiFrames,
  readNiftiImageData,
} from "@neurodesk/webapp-components/file-io";
import { baseStem, MAX_OUTPUT_VOXELS, MIN_MNI_OVERLAP } from "./config.js";
import { computeRegionwiseFunctionnectome, flipVolumeX } from "./functionnectome-core.js";
import { buildResampler, classifyGridAlignment } from "./resampling.js";

/**
 * Sanitize a TSV label cell against tab/newline corruption and spreadsheet formula injection.
 */
export function escapeTsvCell(value) {
  const clean = String(value ?? "").replace(/[\t\r\n]+/g, " ").trim();
  if (/^[\s"]*[=+\-@]/.test(clean)) return `'${clean}`;
  return clean;
}

/**
 * Convert NIfTI header pixdim[4] to seconds using xyzt_units temporal bits.
 */
export function niftiTrSeconds(header) {
  const raw = Number(header?.pixDims?.[4]);
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const tCode = (header?.xyztUnits ?? 0) & 0x38;
  if (tCode === 16) return raw * 1e-3;
  if (tCode === 24) return raw * 1e-6;
  return raw;
}

/**
 * Compute total frame count across dims[4..dims[0]] (handling 4D and 5D NIfTI volumes).
 */
export function niftiFrameCount(header) {
  let frames = 1;
  const ndim = header?.dims?.[0] || 3;
  for (let d = 4; d <= ndim; d++) {
    frames *= Math.max(1, header.dims[d] || 1);
  }
  return frames;
}

/**
 * Allocate a NIfTI-1 float32 ArrayBuffer header + payload view so callers can write frames
 * directly into the NIfTI buffer without an intermediate full-volume copy.
 */
export function allocateFloat32Nifti(dims, affine, { trSec = 0, descrip = "Functionnectome" } = {}) {
  const is4d = dims.length >= 4 && dims[3] > 1;
  const ndim = is4d ? 4 : 3;
  const nx = dims[0];
  const ny = dims[1];
  const nz = dims[2];
  const nt = is4d ? dims[3] : 1;
  const expected = nx * ny * nz * nt;

  const headerSize = 352;
  const buffer = new ArrayBuffer(headerSize + expected * 4);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setInt32(0, 348, true);
  view.setInt16(40, ndim, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, nt, true);
  view.setInt16(50, 1, true);
  view.setInt16(52, 1, true);
  view.setInt16(54, 1, true);

  view.setInt16(70, 16, true); // DT_FLOAT32
  view.setInt16(72, 32, true); // bitpix

  const sx = Math.hypot(affine[0][0], affine[1][0], affine[2][0]) || 1;
  const sy = Math.hypot(affine[0][1], affine[1][1], affine[2][1]) || 1;
  const sz = Math.hypot(affine[0][2], affine[1][2], affine[2][2]) || 1;

  const det =
    affine[0][0] * (affine[1][1] * affine[2][2] - affine[1][2] * affine[2][1]) -
    affine[0][1] * (affine[1][0] * affine[2][2] - affine[1][2] * affine[2][0]) +
    affine[0][2] * (affine[1][0] * affine[2][1] - affine[1][1] * affine[2][0]);
  view.setFloat32(76, det < 0 ? -1 : 1, true);
  view.setFloat32(80, sx, true);
  view.setFloat32(84, sy, true);
  view.setFloat32(88, sz, true);
  view.setFloat32(92, is4d && trSec > 0 ? trSec : 0, true);

  view.setFloat32(108, headerSize, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, is4d ? 2 | 8 : 2);

  const descBytes = new TextEncoder().encode(String(descrip).slice(0, 79));
  bytes.set(descBytes, 148);

  view.setInt16(252, 0, true);
  view.setInt16(254, 4, true); // sform_code = NIFTI_XFORM_MNI_152
  for (let c = 0; c < 4; c++) {
    view.setFloat32(280 + c * 4, affine[0][c], true);
    view.setFloat32(296 + c * 4, affine[1][c], true);
    view.setFloat32(312 + c * 4, affine[2][c], true);
  }

  bytes[344] = 0x6e;
  bytes[345] = 0x2b;
  bytes[346] = 0x31;
  bytes[347] = 0x00;

  const payload = new Float32Array(buffer, headerSize, expected);
  return { buffer, payload, view };
}

export function finalizeNiftiDisplayRange(view, payload) {
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < payload.length; i++) {
    const v = payload[i];
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  view.setFloat32(124, Number.isFinite(maxVal) ? maxVal : 0, true);
  view.setFloat32(128, Number.isFinite(minVal) ? minVal : 0, true);
}

/**
 * Build a minimal, standards-compliant NIfTI-1 float32 ArrayBuffer for 3D or 4D data
 * with exact sform affine and optional TR (seconds).
 */
export function writeFloat32Nifti(data, dims, affine, { trSec = 0, descrip = "Functionnectome" } = {}) {
  const { buffer, payload, view } = allocateFloat32Nifti(dims, affine, { trSec, descrip });
  if (data.length !== payload.length) {
    throw new Error(`NIfTI payload length ${data.length} does not match dims ${dims.join("x")}.`);
  }
  payload.set(data);
  finalizeNiftiDisplayRange(view, payload);
  return buffer;
}

/**
 * Inspect an input NIfTI buffer and report its shape, affine, TR, and alignment with the prior grid.
 */
export async function inspectFunctionalInput(niftiBytes, priorDims, priorAffine) {
  const rawBuf = await decodeNiftiBuffer(niftiBytes);
  const header = parseNiftiHeader(rawBuf);
  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  const nFrames = niftiFrameCount(header);
  const affine = header.affine.map((row) => Array.from(row));
  const trSec = niftiTrSeconds(header);
  const alignment = classifyGridAlignment(dims, affine, priorDims, priorAffine);
  return {
    dims,
    nFrames,
    is4D: nFrames > 1,
    affine,
    trSec,
    sformCode: header.sformCode,
    qformCode: header.qformCode,
    alignment,
  };
}

/**
 * Format regional summary TSV with prior provenance and spreadsheet-safe cell escaping.
 */
export function buildRegionSummaryTsv(result, { priorName, outputGridNote, escape = true }) {
  const fmt = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "no prior coverage" : v.toFixed(6));
  const cell = (v) => (escape ? escapeTsvCell(v) : String(v ?? "").replace(/[\t\r\n]+/g, " ").trim());

  const lines = [
    `# prior: ${cell(priorName)}`,
    `# output_grid: ${cell(outputGridNote)}`,
    `# active_regions: ${result.activeRegionCount}/${result.totalRegionCount}`,
    `# covered_voxels: ${result.coveredVoxels} (multi_parcel: ${result.multiParcelVoxels}, zero_coverage: ${result.zeroCoverageVoxels})`,
    [
      "region_id",
      "label",
      "gm_voxels",
      "fov_coverage",
      "mean_gm_median_signal",
      "covered_voxels",
      "projected_mean",
      "projected_peak",
      "status",
    ].join("\t"),
  ];

  for (const row of result.regionStats) {
    lines.push(
      [
        cell(row.id),
        cell(row.label),
        String(row.gmVoxels),
        row.fovCoverage.toFixed(4),
        fmt(row.meanMedianSignal),
        String(row.wmVoxels),
        fmt(row.wmMeanProjected),
        fmt(row.wmPeakProjected),
        cell(row.status),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Run the full Functionnectome regionwise projection pipeline on NIfTI bytes + loaded prior.
 */
export async function runFunctionnectomePipeline({
  boldBytes,
  boldName = "bold.nii.gz",
  prior,
  wmMaskBytes = null,
  maskOutput = true,
  allowResample = false,
  onProgress = null,
}) {
  const notices = [];
  const warnings = [];

  const rawBoldBuf = await decodeNiftiBuffer(boldBytes);
  const header = parseNiftiHeader(rawBoldBuf);
  const inDims = [header.dims[1], header.dims[2], header.dims[3]];
  const nFrames = niftiFrameCount(header);
  const inAffine = header.affine.map((row) => Array.from(row));
  const trSec = niftiTrSeconds(header);

  if (header.sformCode !== 4 && header.qformCode !== 4) {
    warnings.push(
      `Input NIfTI header is not tagged as MNI152 (sform_code=${header.sformCode}, qform_code=${header.qformCode}). ` +
        "Verify the scan is spatially normalized to MNI152 space before scientific interpretation.",
    );
  }

  const priorDims = prior.dims;
  const priorAffine = prior.affine;
  const priorNvox = priorDims[0] * priorDims[1] * priorDims[2];

  if (priorNvox * nFrames > MAX_OUTPUT_VOXELS) {
    throw new Error(
      `Output volume (${priorDims.join("×")}×${nFrames} = ${(priorNvox * nFrames).toLocaleString()} voxels) ` +
        `exceeds browser memory limit (${MAX_OUTPUT_VOXELS.toLocaleString()} voxels). ` +
        "Trim the 4D run or use the Functionnectome CLI for very long sessions.",
    );
  }

  if (nFrames === 1) {
    warnings.push(
      "Input volume is 3D (single map). Functionnectome is designed primarily for 4D BOLD fMRI before GLM; " +
        "3D statistical maps are projected as a single frame for exploratory visualization.",
    );
  }

  // Classify alignment with prior MNI152 grid.
  const alignment = classifyGridAlignment(inDims, inAffine, priorDims, priorAffine);

  let flipLR = false;
  let resampler = null;
  let outputAffine = priorAffine;
  let outputGridNote = `${priorDims.join("x")} MNI152 prior grid`;

  if (alignment.kind === "exact") {
    outputAffine = inAffine;
    outputGridNote = `${inDims.join("x")} exact match to prior grid`;
    notices.push(`Input matches prior grid (${inDims.join("×")}, LAS).`);
  } else if (alignment.kind === "flip-x") {
    flipLR = true;
    outputAffine = inAffine;
    outputGridNote = `${inDims.join("x")} RAS (L-R flipped to LAS during projection, restored on output)`;
    notices.push("Input is in RAS orientation; left-right flipped to match LAS priors and restored on output.");
  } else if (alignment.kind === "integer-offset") {
    if (alignment.overlapFraction < MIN_MNI_OVERLAP) {
      throw new Error(
        `Input bounding box overlaps only ${(alignment.overlapFraction * 100).toFixed(1)}% of the MNI152 prior grid. ` +
          "Normalize the functional scan to MNI152 space first.",
      );
    }
    resampler = buildResampler(inDims, inAffine, priorDims, priorAffine, { order: 0 });
    outputAffine = priorAffine;
    outputGridNote = `${priorDims.join("x")} prior grid (exact integer-offset alignment from ${inDims.join("x")})`;
    notices.push(
      `Aligned ${inDims.join("×")} input to ${priorDims.join("×")} prior grid via exact integer voxel offset [${alignment.offset.join(", ")}].`,
    );
  } else {
    if (alignment.overlapFraction < MIN_MNI_OVERLAP) {
      throw new Error(
        `Input overlaps only ${(alignment.overlapFraction * 100).toFixed(1)}% of the MNI152 prior space and does not appear to be in MNI152 space. ` +
          "Normalize the scan to MNI152 space (e.g. with FastPrep or ANTs) before projecting.",
      );
    }
    if (!allowResample) {
      throw new Error(
        `Input grid (${inDims.join("×")}, ${alignment.inVoxelSize.map((v) => v.toFixed(1)).join("×")} mm) ` +
          `differs from the prior grid (${priorDims.join("×")}, ${alignment.priorVoxelSize.map((v) => v.toFixed(1)).join("×")} mm). ` +
          "Enable 'Resample input to prior MNI grid' to project onto the prior grid.",
      );
    }
    resampler = buildResampler(inDims, inAffine, priorDims, priorAffine, { order: 1 });
    outputAffine = priorAffine;
    outputGridNote = `${priorDims.join("x")} MNI152 prior grid (trilinearly resampled from ${inDims.join("x")})`;
    notices.push(
      `Resampled ${inDims.join("×")} input onto the ${priorDims.join("×")} MNI152 prior grid (trilinear interpolation). ` +
        "Output is written on the prior grid.",
    );
  }

  // Optional white-matter output mask alignment (fixes upstream's all-axis flip bug: x-flip only!).
  let wmMask = null;
  if (wmMaskBytes) {
    const rawMaskBuf = await decodeNiftiBuffer(wmMaskBytes);
    const { data: rawMask, header: maskHeader, dims: maskDims } = readNiftiImageData(rawMaskBuf, Float32Array);
    const maskAffine = maskHeader.affine.map((row) => Array.from(row));
    const maskAlign = classifyGridAlignment(maskDims, maskAffine, priorDims, priorAffine);

    let alignedMaskFloat;
    if (maskAlign.kind === "exact") {
      alignedMaskFloat = rawMask;
    } else if (maskAlign.kind === "flip-x") {
      alignedMaskFloat = flipVolumeX(rawMask, priorDims);
      notices.push("Output WM mask was in RAS orientation; flipped along x-axis only to match LAS priors.");
    } else {
      const maskResampler = buildResampler(maskDims, maskAffine, priorDims, priorAffine, { order: 0 });
      alignedMaskFloat = maskResampler.resampleFrame(rawMask);
      notices.push(`Resampled output WM mask (${maskDims.join("×")}) to prior grid (nearest-neighbor).`);
    }

    wmMask = new Uint8Array(priorNvox);
    let maskNonZero = 0;
    for (let v = 0; v < priorNvox; v++) {
      if (alignedMaskFloat[v] !== 0 && Number.isFinite(alignedMaskFloat[v])) {
        wmMask[v] = 1;
        maskNonZero++;
      }
    }
    if (maskNonZero === 0) {
      throw new Error("The supplied white-matter output mask contains no non-zero voxels inside the prior grid.");
    }
  }

  // Decode functional frames as float32 and stream frame-by-frame directly into the final NIfTI buffer.
  const { data: allFrames, frames: decodedFrames } = readNiftiFrames(rawBoldBuf, Float32Array);
  const effectiveFrames = decodedFrames || nFrames;
  const inNvox = inDims[0] * inDims[1] * inDims[2];
  const resampleScratch = resampler ? new Float32Array(priorNvox) : null;

  const getFrame = (t) => {
    const srcFrame = allFrames.subarray(t * inNvox, (t + 1) * inNvox);
    if (!resampler) return srcFrame;
    return resampler.resampleFrame(srcFrame, resampleScratch);
  };

  const stem = baseStem(boldName);
  const outDims = effectiveFrames > 1 ? [...priorDims, effectiveFrames] : [...priorDims];
  const outNii = allocateFloat32Nifti(outDims, outputAffine, {
    trSec,
    descrip: `Functionnectome (${prior.shortName || prior.name})`,
  });

  const proj = computeRegionwiseFunctionnectome({
    getFrame,
    nFrames: effectiveFrames,
    dims: priorDims,
    prior,
    wmMask,
    maskOutput,
    flipLR,
    fovMask: resampler ? resampler.fovMask : null,
    outputTarget: outNii.payload,
    onProgress,
  });

  finalizeNiftiDisplayRange(outNii.view, outNii.payload);

  if (proj.droppedRegions.length > 0) {
    warnings.push(
      `${proj.droppedRegions.length} of ${proj.totalRegionCount} prior regions had no voxels inside the input FOV/template mask and were excluded from both numerator and denominator.`,
    );
  }
  const lowFovRegions = proj.regionStats.filter((r) => r.status === "ok" && r.fovCoverage < 0.5);
  if (lowFovRegions.length > 0) {
    const minCov = Math.min(...lowFovRegions.map((r) => r.fovCoverage));
    warnings.push(
      `${lowFovRegions.length} active regions have <50% FOV coverage (minimum ${(minCov * 100).toFixed(0)}%); out-of-FOV voxels were excluded from their medians.`,
    );
  }

  const functionnectomeNii = outNii.buffer;
  const sumPmapNii = writeFloat32Nifti(proj.sumPmap, priorDims, outputAffine, {
    descrip: `Functionnectome sum_probaMaps (${prior.shortName || prior.name})`,
  });
  const summaryTsv = buildRegionSummaryTsv(proj, {
    priorName: prior.name,
    outputGridNote,
    escape: true,
  });
  const summaryTsvRaw = buildRegionSummaryTsv(proj, {
    priorName: prior.name,
    outputGridNote,
    escape: false,
  });

  return {
    stem,
    dims: priorDims,
    nFrames: effectiveFrames,
    trSec,
    outputAffine,
    outputGridNote,
    priorName: prior.name,
    priorShortName: prior.shortName || prior.name,
    notices,
    warnings,
    activeRegionCount: proj.activeRegionCount,
    totalRegionCount: proj.totalRegionCount,
    droppedRegions: proj.droppedRegions,
    coveredVoxels: proj.coveredVoxels,
    multiParcelVoxels: proj.multiParcelVoxels,
    zeroCoverageVoxels: proj.zeroCoverageVoxels,
    regionStats: proj.regionStats,
    files: {
      functionnectome: {
        name: `${stem}_functionnectome.nii`,
        buffer: functionnectomeNii,
      },
      sumPmap: {
        name: `${stem}_sum_probaMaps_regions.nii`,
        buffer: sumPmapNii,
      },
      summaryTsv: {
        name: `${stem}_region_summary.tsv`,
        text: summaryTsv,
        rawText: summaryTsvRaw,
      },
    },
  };
}
