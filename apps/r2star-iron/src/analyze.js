import { analyzeR2Star } from "@neurodesk/r2star-iron";
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { checkLabels, imageResult, requireGrid, voxelSize } from "@neurodesk/analysis-workspace/volume";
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
    throw new Error(
      `${prefix}Physical measurements need a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`
    );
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
    throw new Error(
      `Invalid NIfTI vox_offset (${hdr.voxOffset}); expected >= ${minDataOffset} for single-file NIfTI-${hdr.version}.`
    );
  }
  return { hdr, dataOffset };
}

async function readNiftiFlex(file, { require4D = false, reference = null, allowNonFinite = false } = {}) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset } = checkGeometry(parseNiftiVolumeHeader(raw), raw.byteLength, file?.name);
  const ndim = hdr.dims[0];
  if (require4D) {
    if (ndim !== 4) {
      throw new Error(
        `Expected a 4D multi-echo NIfTI volume (got dim[0]=${ndim}). Stack per-echo 3D NIfTI volumes along the 4th dimension before loading.`
      );
    }
  } else if (!Number.isInteger(ndim) || ndim < 2 || ndim > 4) {
    throw new Error(`Unsupported mask NIfTI dimensionality dim[0]=${ndim}; expected 2D or 3D.`);
  }

  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  const nz = ndim >= 3 ? hdr.dims[3] : 1;
  const frames = ndim >= 4 ? hdr.dims[4] : 1;
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Invalid spatial dimensions [${hdr.dims.slice(1, 4).join(", ")}].`);
  }
  if (require4D && (!Number.isInteger(frames) || frames < 3)) {
    throw new Error(`Multi-echo R2* mapping requires at least 3 echoes in dim[4] (got ${frames}).`);
  }
  if (!require4D && frames !== 1) {
    throw new Error(`ROI label mask must be 3D (got dim[4]=${frames}).`);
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
    if (!allowNonFinite && !Number.isFinite(val)) {
      throw new Error("The NIfTI image contains non-finite intensities.");
    }
    data[i] = val;
  }

  const grid = {
    dims,
    frames,
    affine: hdr.affine,
    transforms: hdr.transforms,
    version: hdr.version,
    data,
    fileName: file?.name || "",
    assumedUnitsMm: (hdr.xyztUnits & 7) === 0,
  };
  if (reference) requireGrid(reference, grid);
  return grid;
}

function numVal(v, digits = 4) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return Number(v.toFixed(digits));
}

function toFiniteFloat32(arr) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

const MODEL_TITLES = {
  mono_exp: "Mono-exponential NLLS",
  sqexp: "Second-moment noise floor (SQEXP)",
  offset: "Constant noise offset",
  truncation: "Automated R² tail truncation",
  wls_loglin: "Weighted log-linear (WLS)",
};

export async function analyze(inputs, params, reportProgress) {
  const imageFiles = inputs.image ?? [];
  if (!imageFiles.length) {
    throw new Error("A 4D multi-echo GRE NIfTI volume is required.");
  }
  const img = await readNiftiFlex(imageFiles[0], { require4D: true, allowNonFinite: true });

  let maskVol = null;
  let labels = null;
  if (inputs.mask?.length) {
    maskVol = await readNiftiFlex(inputs.mask[0], { require4D: false, reference: img });
    checkLabels(maskVol.data);
    labels = maskVol.data;
  }

  const ioWarnings = [];
  const unitlessNames = [img, maskVol]
    .filter((v) => v?.assumedUnitsMm)
    .map((v) => v.fileName)
    .filter(Boolean);
  if ([img, maskVol].some((v) => v?.assumedUnitsMm)) {
    ioWarnings.push(
      unitlessNames.length
        ? `Spatial units unspecified (xyzt_units=0) in ${unitlessNames.join(", ")}; assumed millimetres.`
        : "Spatial units unspecified (xyzt_units=0); assumed millimetres."
    );
  }

  const model = params.model ?? "mono_exp";
  const licCalibration = params.licCalibration ?? "none";

  const minEchoesNum = Number(params.minEchoes ?? 3);
  if (model === "truncation" && !Number.isInteger(minEchoesNum)) {
    throw new Error(`Truncation minimum echoes (${params.minEchoes}) must be an integer.`);
  }

  const res = analyzeR2Star({
    data: img.data,
    dims: img.dims,
    frames: img.frames,
    voxelVolumeMm3: voxelSize(img),
    echoTimesMs: params.echoTimesMs,
    model,
    licCalibration,
    labels,
    maskThresholdPct: Number(params.maskThresholdPct ?? 8),
    r2MaxS1: Number(params.r2MaxS1 ?? 2000),
    minR2: Number(params.minR2 ?? 0),
    truncationR2Target: Number(params.truncationR2Target ?? 0.995),
    minEchoes: minEchoesNum,
    onProgress: typeof reportProgress === "function" ? (f) => reportProgress(f, "Fitting R2* decay") : null,
  });

  const hasLic = licCalibration !== "none";
  const hasNf = model === "sqexp" || model === "offset";
  const isTrunc = model === "truncation";

  const columns = [
    "region",
    "eligible_voxels",
    "valid_voxels",
    "t2star_finite_voxels",
    "volume_ml",
    "r2star_median_s1",
    "r2star_iqr_s1",
    "t2star_median_ms",
    "t2star_iqr_ms",
    "s0_median",
    "fit_r2_median",
  ];
  if (hasNf) columns.push("noise_floor_median");
  if (isTrunc) columns.push("echoes_used_median");
  if (hasLic) {
    columns.push("lic_median_mg_g", "lic_iqr_mg_g", "lic_median_umol_g");
  }

  const mkRow = (name, r) => {
    const row = [
      name,
      r.eligibleVoxels,
      r.validVoxels,
      r.t2starFiniteVoxels,
      numVal(r.validVolumeMl, 4),
      numVal(r.r2starS1.median, 3),
      numVal(r.r2starS1.iqr, 3),
      numVal(r.t2starMs.median, 3),
      numVal(r.t2starMs.iqr, 3),
      numVal(r.s0.median, 2),
      numVal(r.fitR2.median, 4),
    ];
    if (hasNf) row.push(numVal(r.noiseFloor?.median, 2));
    if (isTrunc) row.push(numVal(r.echoesUsed?.median, 1));
    if (hasLic) {
      row.push(
        numVal(r.licMgG?.median, 3),
        numVal(r.licMgG?.iqr, 3),
        numVal(r.licUmolG?.median, 2)
      );
    }
    return row;
  };

  const rows = [mkRow("whole_mask", res.wholeSummary)];
  for (const r of res.roiSummaries) {
    rows.push(mkRow(`roi_${r.label}`, r));
  }

  const plots = [];
  if (res.histogram.labels.length) {
    plots.push({
      title: `R2* Distribution (${MODEL_TITLES[model] ?? model})`,
      kind: "bar",
      labels: res.histogram.labels,
      values: res.histogram.counts,
    });
  }
  if (res.medianDecayCurve.length) {
    plots.push({
      title: "Median Observed Signal Decay Across Echoes",
      kind: "line",
      labels: res.echoTimesMs.map((te) => `${te} ms`),
      values: res.medianDecayCurve.map((v) => Number(v.toFixed(2))),
    });
  }

  const metricsTable = {
    ...table(`R2* Relaxometry (${MODEL_TITLES[model] ?? model})`, columns, rows),
    plots,
  };

  const images = {
    r2star_s1: imageResult("R2* map (s⁻¹)", img, toFiniteFloat32(res.maps.r2star)),
    t2star_ms: imageResult("T2* map (ms)", img, toFiniteFloat32(res.maps.t2star)),
    s0: imageResult("Extrapolated S0 map (TE = 0)", img, toFiniteFloat32(res.maps.s0)),
    fit_r2: imageResult("Fit R² map", img, toFiniteFloat32(res.maps.fitR2)),
  };
  if (hasNf && res.maps.noiseFloor) {
    images.noise_floor = imageResult(
      model === "sqexp" ? "RMS noise-floor map (sqrt(eta))" : "Constant offset map (C)",
      img,
      toFiniteFloat32(res.maps.noiseFloor)
    );
  }
  if (isTrunc && res.maps.echoesUsed) {
    images.echoes_used = imageResult("Retained echo count map", img, res.maps.echoesUsed, true);
  }
  if (hasLic && res.maps.lic) {
    images.lic_mg_g = imageResult(
      `Estimated liver iron (${res.calibrationInfo.label}, mg Fe/g dw)`,
      img,
      toFiniteFloat32(res.maps.lic)
    );
  }
  images.usable_mask = imageResult("Binary usable voxel mask", img, res.maps.usableMask, true);
  images.validity_mask = imageResult("QC validity map (1=valid, 2=QC-flagged)", img, res.maps.validityMask, true);

  const w = res.wholeSummary;
  const noteParts = [
    MODEL_TITLES[model] ?? model,
    `${w.validVoxels}/${w.eligibleVoxels} valid voxels`,
    `median R2* = ${Number.isFinite(w.r2starS1.median) ? `${w.r2starS1.median.toFixed(2)} s⁻¹` : "n/a"}`,
    `median T2* = ${Number.isFinite(w.t2starMs.median) ? `${w.t2starMs.median.toFixed(2)} ms` : "n/a"}`,
    `median R² = ${Number.isFinite(w.fitR2.median) ? w.fitR2.median.toFixed(3) : "n/a"}`,
  ];
  if (hasLic && Number.isFinite(w.licMgG?.median)) {
    noteParts.push(
      `median LIC (${res.calibrationInfo.label}) = ${w.licMgG.median.toFixed(2)} mg Fe/g dw (${w.licUmolG.median.toFixed(1)} µmol/g)`
    );
  }
  const allWarnings = [...ioWarnings, ...res.warnings];
  if (allWarnings.length) {
    noteParts.push(allWarnings.join(" "));
  }

  return {
    tables: { metrics: metricsTable },
    images,
    plot: plots[0] ?? null,
    details: {
      model,
      licCalibration,
      echoTimesMs: res.echoTimesMs,
      maskSource: res.maskSource,
      counts: res.counts,
      wholeSummary: res.wholeSummary,
      roiSummaries: res.roiSummaries,
      warnings: allWarnings,
    },
    note: noteParts.join(" · "),
  };
}
