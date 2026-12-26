import { analyzeFieldMap } from "@neurodesk/b1-b0-mapping";
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { checkLabels, imageResult, requireGrid, voxelSize, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

const MAX_VOXELS = 32 * 1024 * 1024;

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

function checkGeometry(hdr, byteLength, name = "") {
  const prefix = name ? `${name}: ` : "";
  const unit = hdr.xyztUnits & 7;
  if (unit > 3 || hdr.affineSource === "fallback") {
    throw new Error(`${prefix}Physical measurements need a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`);
  }
  if (hdr.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(hdr.affine)) < 1e-12) {
    throw new Error(`${prefix}Invalid spatial transform.`);
  }
  const minDataOffset = hdr.version === 2 ? 544 : 352;
  const dataOffset = Math.trunc(hdr.voxOffset);
  if (
    !Number.isFinite(hdr.voxOffset) ||
    hdr.voxOffset !== dataOffset ||
    dataOffset < minDataOffset ||
    dataOffset >= byteLength
  ) {
    throw new Error(`Invalid NIfTI vox_offset (${hdr.voxOffset}); expected >= ${minDataOffset} for single-file NIfTI-${hdr.version}.`);
  }
  return { hdr, dataOffset };
}

async function readNiftiFlex(file, reference = null) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset } = checkGeometry(parseNiftiVolumeHeader(raw), raw.byteLength, file?.name);
  const ndim = hdr.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality dim[0]=${ndim}; expected a 2D, 3D, or 4D volume.`);
  }
  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  const nz = ndim >= 3 ? hdr.dims[3] : 1;
  const frames = ndim >= 4 ? hdr.dims[4] : 1;
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Invalid spatial dimensions [${hdr.dims.slice(1, 4).join(", ")}] for dim[0]=${ndim}.`);
  }
  if (ndim >= 4 && (!Number.isInteger(frames) || frames < 1)) {
    throw new Error(`Invalid 4th dimension dim[4]=${hdr.dims[4]} for dim[0]=${ndim}.`);
  }
  for (let d = 5; d <= ndim; d += 1) {
    if (hdr.dims[d] !== 1) {
      throw new Error(`Unsupported higher NIfTI dimension dim[${d}]=${hdr.dims[d]}.`);
    }
  }
  const dims = [nx, ny, nz];
  const volSize = nx * ny * nz;
  const totalVoxels = volSize * frames;
  if (volSize < 1 || totalVoxels > MAX_VOXELS) {
    throw new Error(
      `Image volume (${dims.join("x")}x${frames}, ${(totalVoxels / 1e6).toFixed(1)}M samples) exceeds the ${(MAX_VOXELS / (1024 * 1024)).toFixed(0)}M-sample limit (${MAX_VOXELS.toLocaleString()}). Crop the volume or drop unused slices/frames before loading.`
    );
  }

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`Unsupported NIfTI scalar datatype code ${hdr.datatype}.`);
  }
  const neededBytes = dataOffset + totalVoxels * type.bytes;
  if (neededBytes > raw.byteLength) {
    throw new Error(`Truncated NIfTI voxel payload: expected ${neededBytes} bytes, got ${raw.byteLength}.`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;
  const data = new Float64Array(totalVoxels);
  for (let i = 0; i < totalVoxels; i += 1) {
    const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
    const val = (type.bigint ? Number(sample) : sample) * slope + inter;
    if (!Number.isFinite(val)) {
      throw new Error("The NIfTI image contains non-finite intensities.");
    }
    data[i] = val;
  }

  const grid = {
    dims,
    affine: hdr.affine,
    transforms: hdr.transforms,
    version: hdr.version,
    xyztUnits: hdr.xyztUnits,
    affineSource: hdr.affineSource,
    fileName: file?.name || "",
    assumedUnitsMm: (hdr.xyztUnits & 7) === 0,
  };
  if (reference) requireGrid(reference, grid);

  const frameList = [];
  for (let t = 0; t < frames; t += 1) {
    frameList.push(data.subarray(t * volSize, (t + 1) * volSize));
  }
  return { ...grid, frames: frameList, frameCount: frames };
}

function toFiniteFloat32(f64) {
  const out = new Float32Array(f64.length);
  for (let i = 0; i < f64.length; i += 1) {
    const v = f64[i];
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

function numVal(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : Number(v.toFixed(6));
}

function histogramPlot(hist, title, xLabel) {
  if (!hist?.centers?.length) return null;
  return {
    title: `${title} (${xLabel})`,
    kind: "bar",
    labels: hist.centers.map((x) => Number(x.toFixed(3))),
    values: hist.counts.map((c) => Number(c)),
  };
}

export async function analyze(inputs, params) {
  const mode = params.mode ?? "b1_afi";
  const primary = await readNiftiFlex(inputs.primary[0]);

  let secondary = null;
  if (inputs.secondary?.length) {
    secondary = await readNiftiFlex(inputs.secondary[0], primary);
  }

  let magnitude = null;
  if (inputs.magnitude?.length) {
    magnitude = await readNiftiFlex(inputs.magnitude[0], primary);
  }

  let maskVol = null;
  let labelMask = null;
  if (inputs.mask?.length) {
    maskVol = await readNiftiFlex(inputs.mask[0], primary);
    if (maskVol.frameCount !== 1) {
      throw new Error("ROI mask must be a single 3D volume.");
    }
    checkLabels(maskVol.frames[0]);
    labelMask = maskVol.frames[0];
  }

  const res = analyzeFieldMap({
    primaryFrames: primary.frames,
    secondaryFrames: secondary ? secondary.frames : null,
    magnitudeFrames: magnitude ? magnitude.frames : null,
    labelMask,
    dims: primary.dims,
    affine: primary.affine,
    options: {
      mode,
      nominalFlipDeg: Number(params.nominalFlipDeg ?? 60),
      tr1Ms: Number(params.tr1Ms ?? 20),
      tr2Ms: Number(params.tr2Ms ?? 100),
      bsPhaseInput: params.bsPhaseInput ?? "pair",
      bsPolarity: params.bsPolarity ?? "positive",
      bsConstantRadPerUt2: Number(params.bsConstantRadPerUt2 ?? 0.007401),
      nominalB1Ut: Number(params.nominalB1Ut ?? 0),
      deltaTeMs: Number(params.deltaTeMs ?? 2.46),
      fieldStrengthT: Number(params.fieldStrengthT ?? 3),
      phaseUnits: params.phaseUnits ?? "auto",
      unwrapMethod: params.unwrapMethod ?? "laplacian_congruent",
      maskThresholdFraction: Number(params.maskThresholdFraction ?? 0.1),
      smoothingFwhmMm: Number(params.smoothingFwhmMm ?? 6),
    },
  });

  const voxelMl = voxelSize(primary) / 1000;
  const isB0 = mode === "b0_dual_echo";
  const isBsNoRel = mode === "b1_bloch_siegert" && !res.maps.b1Relative;
  const pCol = isB0 ? "b0_hz" : isBsNoRel ? "b1_peak_ut" : "b1_relative";
  const sCol = isB0 ? "b0_ppm" : isBsNoRel ? "b1_peak_raw_ut" : "b1_raw";

  const columns = [
    "region",
    "masked_voxels",
    "valid_voxels",
    "out_of_domain_voxels",
    "volume_ml",
    `${pCol}_median`,
    `${pCol}_p25`,
    `${pCol}_p75`,
    `${pCol}_mean`,
    `${pCol}_sd`,
    `${sCol}_median`,
  ];
  const rows = res.roiRows.map((r) => [
    r.label,
    r.maskedVoxels,
    r.validVoxels,
    r.outOfDomainVoxels,
    Number((r.validVoxels * voxelMl).toFixed(4)),
    numVal(r.primary.median),
    numVal(r.primary.p25),
    numVal(r.primary.p75),
    numVal(r.primary.mean),
    numVal(r.primary.sd),
    numVal(r.secondary?.median),
  ]);

  const titleByMode = {
    b1_afi: "Transmit B1+ Field Map (AFI)",
    b1_dam: "Transmit B1+ Field Map (DAM)",
    b1_bloch_siegert: "Transmit B1+ Field Map (Bloch-Siegert)",
    b0_dual_echo: `Dual-Echo B0 Field Map (${res.options.unwrapMethod})`,
  };
  const histLabel = isB0 ? "B0 off-resonance (Hz)" : isBsNoRel ? "Peak B1+ (µT)" : "Relative B1+ (actual / nominal)";
  const plot = histogramPlot(res.histogram, `${titleByMode[mode]} Distribution`, histLabel);
  const metricsTable = {
    ...table(titleByMode[mode], columns, rows),
    plots: plot ? [plot] : [],
  };

  const images = {};
  if (isB0) {
    images.b0_hz = imageResult("B0 field map (Hz)", primary, toFiniteFloat32(res.maps.b0Hz));
    images.b0_ppm = imageResult("B0 field map (ppm, CEST compatible)", primary, toFiniteFloat32(res.maps.b0Ppm));
    if (res.maps.unwrappedPhaseRad) {
      images.unwrapped_phase_rad = imageResult("Unwrapped phase (rad)", primary, toFiniteFloat32(res.maps.unwrappedPhaseRad));
    }
  } else {
    if (res.maps.b1Relative) {
      images.b1_relative = imageResult("Relative B1+ map (1 = nominal)", primary, toFiniteFloat32(res.maps.b1Relative));
    }
    if (res.maps.b1Raw) {
      images.b1_raw = imageResult("Raw unsmoothed B1+ map", primary, toFiniteFloat32(res.maps.b1Raw));
    }
    if (res.maps.b1PeakUt) {
      images.b1_ut = imageResult("Peak B1+ map (µT)", primary, toFiniteFloat32(res.maps.b1PeakUt));
    }
  }
  images.usable_mask = imageResult("Binary usable voxel mask", primary, res.maps.usableMask, true);
  images.validity_mask = imageResult("QC validity map (1=valid, 2=out-of-domain)", primary, res.maps.validityMask, true);

  const w = res.roiRows[0];
  const unitStr = isB0 ? " Hz" : isBsNoRel ? " µT" : "";
  const noteParts = [
    titleByMode[mode],
    `${w.validVoxels}/${w.maskedVoxels} valid voxels`,
    `median = ${w.primary.median != null ? `${w.primary.median.toFixed(isB0 ? 2 : 4)}${unitStr}` : "n/a"}`,
    `IQR = [${w.primary.p25 != null ? w.primary.p25.toFixed(isB0 ? 2 : 3) : "n/a"}, ${w.primary.p75 != null ? w.primary.p75.toFixed(isB0 ? 2 : 3) : "n/a"}]${unitStr}`,
  ];
  if (isB0 && w.secondary?.median != null) {
    noteParts.push(`median ppm = ${w.secondary.median.toFixed(4)} ppm`);
  }
  const allWarnings = [...volumeWarnings([primary, secondary, magnitude, maskVol]), ...res.warnings];
  if (allWarnings.length) noteParts.push(allWarnings.join(" "));

  return {
    tables: { metrics: metricsTable },
    images,
    plot,
    details: {
      mode,
      summary: res.summary,
      maskSource: res.maskSource,
      resolvedPhaseUnits: res.resolvedPhaseUnits,
      warnings: allWarnings,
      roiRows: res.roiRows,
    },
    note: noteParts.join(" · "),
  };
}
