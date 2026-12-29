import { analyzeCartilageVolume } from "@neurodesk/cartilage-t1rho";
import { requireGrid, checkLabels, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";
import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader, affineDeterminant3 } from "@neurodesk/webapp-components/file-io/nifti-volume";

const NIFTI_DATATYPE_BYTES = {
  2: 1,
  4: 2,
  8: 4,
  16: 4,
  64: 8,
  256: 1,
  512: 2,
  768: 4,
};

const MAX_DECODED_4D_SAMPLES = 32 * 1024 * 1024;
const MAX_DECODED_3D_VOXELS = 16 * 1024 * 1024;

function validateNiftiHeaderCommon(bytes, header, roleLabel) {
  if (header.version !== 1) {
    throw new Error(`${roleLabel} must be a NIfTI-1 file.`);
  }
  const bytesPerVoxel = NIFTI_DATATYPE_BYTES[header.datatype];
  if (!bytesPerVoxel) {
    throw new Error(`Unsupported NIfTI datatype ${header.datatype} in ${roleLabel}.`);
  }
  const view = bytes instanceof ArrayBuffer
    ? new DataView(bytes)
    : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const littleEndian = view.getInt32(0, true) === 348;
  const bitpix = view.getInt16(72, littleEndian);
  if (bitpix !== bytesPerVoxel * 8) {
    throw new Error(
      `${roleLabel} header bitpix (${bitpix}) does not match datatype ${header.datatype} (expected ${bytesPerVoxel * 8}).`
    );
  }
  const voxOffset = header.voxOffset;
  if (!Number.isFinite(voxOffset) || !Number.isInteger(voxOffset) || voxOffset < 352) {
    throw new Error(`${roleLabel} has an invalid single-file vox_offset (< 352).`);
  }
  if ((header.xyztUnits & 7) > 3 || header.affineSource === "fallback") {
    throw new Error(`${roleLabel} requires a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`);
  }
  if (
    header.affine.flat().some((x) => !Number.isFinite(x)) ||
    Math.abs(affineDeterminant3(header.affine)) < 1e-12
  ) {
    throw new Error(`Invalid spatial transform in ${roleLabel}.`);
  }
  return { bytesPerVoxel, littleEndian, view };
}

/**
 * Decode scaled or float64 NIfTI-1 payloads directly into Float64Array so
 * scaled integer scans (e.g. tiny scl_slope + large scl_inter) preserve full decay precision.
 */
function decodeNiftiPayloadFloat64(view, header, count, littleEndian) {
  const slope = view.getFloat32(112, littleEndian);
  const inter = view.getFloat32(116, littleEndian);
  const hasScaling = Number.isFinite(slope) && slope !== 0 && (slope !== 1 || (Number.isFinite(inter) && inter !== 0));
  const useSlope = hasScaling ? slope : 1;
  const useInter = hasScaling && Number.isFinite(inter) ? inter : 0;
  const out = new Float64Array(count);
  const base = header.voxOffset;
  const dt = header.datatype;
  for (let i = 0; i < count; i += 1) {
    let raw;
    if (dt === 2) raw = view.getUint8(base + i);
    else if (dt === 4) raw = view.getInt16(base + i * 2, littleEndian);
    else if (dt === 8) raw = view.getInt32(base + i * 4, littleEndian);
    else if (dt === 16) raw = view.getFloat32(base + i * 4, littleEndian);
    else if (dt === 64) raw = view.getFloat64(base + i * 8, littleEndian);
    else if (dt === 256) raw = view.getInt8(base + i);
    else if (dt === 512) raw = view.getUint16(base + i * 2, littleEndian);
    else raw = view.getUint32(base + i * 4, littleEndian);
    out[i] = raw * useSlope + useInter;
  }
  return out;
}

/**
 * Physical voxel spacing (mm) from header.affine column norms.
 * Note: parseNiftiVolumeHeader already converts header.affine spatial units (mm/um/m) to mm.
 */
function spacingMmFromAffine(affine) {
  return [0, 1, 2].map((col) => Math.hypot(affine[0][col], affine[1][col], affine[2][col]));
}

async function readPrimary4dVolume(file) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const { bytesPerVoxel, littleEndian, view } = validateNiftiHeaderCommon(bytes, header, "Cartilage 4D series");

  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 4 || ndim > 7) {
    throw new Error(`Cartilage series must be 4D (found dim[0]=${ndim}).`);
  }
  if (ndim >= 5 && header.dims.slice(5, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error("Cartilage series cannot have trailing dimensions > 1.");
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  const nt = header.dims[4];
  if (
    !Number.isInteger(nx) || nx < 1 ||
    !Number.isInteger(ny) || ny < 1 ||
    !Number.isInteger(nz) || nz < 1 ||
    !Number.isInteger(nt) || nt < 3
  ) {
    throw new Error(`Unsupported 4D cartilage dimensions: ${nx}x${ny}x${nz}x${nt} (requires at least 3 frames).`);
  }
  const spatialVoxels = nx * ny * nz;
  const expectedVoxels = spatialVoxels * nt;
  if (spatialVoxels > MAX_DECODED_3D_VOXELS || expectedVoxels > MAX_DECODED_4D_SAMPLES) {
    throw new Error(
      `Cartilage 4D volume (${nx}x${ny}x${nz}x${nt} = ${expectedVoxels.toLocaleString()} samples) exceeds browser working-set limit (${MAX_DECODED_4D_SAMPLES.toLocaleString()} samples). Crop the ROI slab before loading.`
    );
  }
  if (header.voxOffset + expectedVoxels * bytesPerVoxel > bytes.byteLength) {
    throw new Error("Cartilage 4D NIfTI payload is truncated.");
  }
  const slope = view.getFloat32(112, littleEndian);
  const inter = view.getFloat32(116, littleEndian);
  const needsFloat64 =
    header.datatype === 64 ||
    (Number.isFinite(slope) && slope !== 0 && (slope !== 1 || (Number.isFinite(inter) && inter !== 0)));
  const data = needsFloat64
    ? decodeNiftiPayloadFloat64(view, header, expectedVoxels, littleEndian)
    : readNiftiFrames(bytes).data;
  if (data.length !== expectedVoxels) {
    throw new Error(`Cartilage payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}x${nt}).`);
  }
  return { ...header, dims: [nx, ny, nz], frames: nt, spacingMm: spacingMmFromAffine(header.affine), data };
}

async function readCompanion3dMask(file, reference, roleLabel) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const { bytesPerVoxel } = validateNiftiHeaderCommon(bytes, header, roleLabel);

  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality dim[0]=${ndim} in ${roleLabel}; expected 2D or 3D.`);
  }
  if (ndim >= 4 && header.dims.slice(4, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error(`${roleLabel} must be a single 3D mask (trailing dimensions must equal 1).`);
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = ndim === 2 ? 1 : header.dims[3];
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Unsupported ${roleLabel} dimensions: ${nx}x${ny}x${nz}.`);
  }
  const expectedVoxels = nx * ny * nz;
  if (expectedVoxels > MAX_DECODED_3D_VOXELS) {
    throw new Error(`${roleLabel} (${nx}x${ny}x${nz}) exceeds browser working-set limit.`);
  }
  if (header.voxOffset + expectedVoxels * bytesPerVoxel > bytes.byteLength) {
    throw new Error(`${roleLabel} payload is truncated.`);
  }
  const { data } = readNiftiFrames(bytes);
  if (data.length !== expectedVoxels) {
    throw new Error(`${roleLabel} payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}).`);
  }
  if (!data.every(Number.isFinite)) {
    throw new Error(`${roleLabel} contains non-finite values.`);
  }
  const vol = { ...header, dims: [nx, ny, nz], data, fileName: file?.name || "", assumedUnitsMm: (header.xyztUnits & 7) === 0 };
  if (reference) requireGrid(reference, vol);
  return vol;
}

function fmt(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return Number(v.toFixed(digits));
}

export async function analyze(inputs, params, reportProgress) {
  const ser = await readPrimary4dVolume(inputs.image[0]);
  const [nx, ny, nz] = ser.dims;
  const nt = ser.frames;

  const contrast = params.contrast ?? "t1rho";
  const timesMs = params.timesMs ?? "";
  const model = params.model ?? "mono_nls";
  const dropFirstEcho = params.dropFirstEcho ?? "no";
  const r2Threshold = Number(params.r2Threshold ?? 0.7);
  const minTimeMs = Number(params.minTimeMs ?? 1);
  const maxTimeMs = Number(params.maxTimeMs ?? 250);
  const backgroundFraction = Number(params.backgroundFraction ?? 0.05);

  let maskVol = null;
  if (inputs.mask?.length) {
    maskVol = await readCompanion3dMask(inputs.mask[0], ser, "Cartilage mask");
    const roiIds = checkLabels(maskVol.data);
    if (!roiIds.length) {
      throw new Error("The supplied cartilage mask contains no nonzero labels.");
    }
  }

  let boneVol = null;
  if (inputs.bone_mask?.length) {
    boneVol = await readCompanion3dMask(inputs.bone_mask[0], ser, "Subchondral bone mask");
    const boneIds = checkLabels(boneVol.data);
    if (!boneIds.length) {
      throw new Error("The supplied subchondral bone mask contains no nonzero labels.");
    }
  }

  const result = analyzeCartilageVolume(
    {
      data: ser.data,
      dims: [nx, ny, nz, nt],
      spacingMm: ser.spacingMm,
      affine: ser.affine,
      mask: maskVol ? maskVol.data : null,
      boneMask: boneVol ? boneVol.data : null,
    },
    {
      contrast,
      timesMs,
      model,
      dropFirstEcho,
      r2Threshold,
      minTimeMs,
      maxTimeMs,
      backgroundFraction,
      onProgress: (frac) => {
        if (typeof reportProgress === "function") reportProgress(Math.round(frac * 100));
      },
    }
  );

  const isT1rho = contrast === "t1rho";
  const timeLabel = isT1rho ? "T1rho" : "T2";
  const rateLabel = isT1rho ? "R1rho" : "R2";
  const axisUnit = isT1rho ? "TSL" : "TE";
  const hasOffset = model === "mono_offset_nls";
  const hasLaminar = result.laminarApplied;

  const columns = [
    "compartment",
    "mask_voxels",
    "valid_voxels",
    "retained_pct",
    "volume_mm3",
    `${timeLabel.toLowerCase()}_median_ms`,
    `${timeLabel.toLowerCase()}_mean_ms`,
    `${timeLabel.toLowerCase()}_sd_ms`,
    `${timeLabel.toLowerCase()}_iqr_ms`,
    `${rateLabel.toLowerCase()}_median_s`,
    "r2_median",
    ...(hasOffset ? ["offset_median"] : []),
    ...(hasLaminar ? ["deep_median_ms", "superficial_median_ms", "laminar_delta_ms"] : []),
  ];

  const rows = result.compartments.map((c) => [
    c.name,
    c.totalVoxels,
    c.validVoxels,
    fmt(c.retainedPct, 1),
    fmt(c.volumeMm3, 2),
    fmt(c.medianTimeMs, 2),
    fmt(c.meanTimeMs, 2),
    fmt(c.sdTimeMs, 2),
    fmt(c.iqrTimeMs, 2),
    fmt(c.medianRatePerSec, 3),
    fmt(c.medianR2, 4),
    ...(hasOffset ? [fmt(c.medianOffset, 3)] : []),
    ...(hasLaminar ? [fmt(c.deepMedianMs, 2), fmt(c.superficialMedianMs, 2), fmt(c.laminarDeltaMs, 2)] : []),
  ]);

  const timeLabels = result.decayCurve.timesMs.map((t) => `${t} ms`);
  const plots = [
    {
      title: `Median Cartilage Signal vs ${axisUnit} (observed)`,
      kind: "line",
      labels: timeLabels,
      values: result.decayCurve.observedMedian.map((v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : Number.NaN)),
    },
    {
      title: `Fitted ${timeLabel} Decay Curve (${Number.isFinite(result.decayCurve.curveFitTimeMs) ? `${result.decayCurve.curveFitTimeMs.toFixed(1)} ms` : "n/a"})`,
      kind: "line",
      labels: timeLabels,
      values: result.decayCurve.fittedCurve.map((v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : Number.NaN)),
    },
  ];

  const modelName =
    model === "mono_nls"
      ? "Mono-exponential NLLS"
      : model === "mono_offset_nls"
        ? "Baseline-offset NLLS"
        : "Log-linear OLS";
  const echoSuffix = result.dropFirstEcho ? " (Echo 1 dropped)" : "";

  const metricsTable = {
    ...table(`Cartilage ${timeLabel} — ${modelName}${echoSuffix}`, columns, rows),
    plots,
  };

  const curveCols = [`${axisUnit.toLowerCase()}_ms`, "used_in_fit", "observed_median_signal", "fitted_signal"];
  const curveRows = result.decayCurve.timesMs.map((t, i) => [
    t,
    result.decayCurve.fittedMask[i] ? "yes" : "no",
    fmt(result.decayCurve.observedMedian[i], 5),
    fmt(result.decayCurve.fittedCurve[i], 5),
  ]);
  const decayCurveTable = table(`Median Cartilage Decay Curve (${axisUnit})`, curveCols, curveRows);

  const images = {
    relaxation_time_ms: imageResult(`${timeLabel} Map (ms)`, ser, result.maps.timeMap),
    relaxation_rate_s: imageResult(`${rateLabel} Rate Map (s⁻¹)`, ser, result.maps.rateMap),
    s0_amplitude: imageResult("Equilibrium Signal S0", ser, result.maps.s0Map),
    r2_map: imageResult("Goodness-of-Fit R²", ser, result.maps.r2Map),
    fit_status_map: imageResult("Fit Status (1=Valid, 2=Low R², 3=Clamped, 4=Failed)", ser, result.maps.statusMap, true),
    ...(result.maps.offsetMap ? { offset_map: imageResult("Baseline Offset C", ser, result.maps.offsetMap) } : {}),
    ...(result.maps.laminarZoneMap
      ? { laminar_zone_map: imageResult("Laminar Zone (1=Deep, 2=Superficial)", ser, result.maps.laminarZoneMap, true) }
      : {}),
  };

  const primary = result.compartments[0];
  const noteParts = [
    `${timeLabel} · ${modelName}${echoSuffix}`,
    `${result.counts.valid}/${result.counts.totalMasked} valid voxels`,
    Number.isFinite(primary.medianTimeMs) ? `median ${timeLabel} = ${primary.medianTimeMs.toFixed(2)} ms` : null,
    Number.isFinite(primary.medianR2) ? `R² = ${primary.medianR2.toFixed(4)}` : null,
    hasLaminar && Number.isFinite(primary.laminarDeltaMs)
      ? `Deep ${primary.deepMedianMs.toFixed(1)} → Sup ${primary.superficialMedianMs.toFixed(1)} ms (${primary.laminarDeltaMs >= 0 ? "+" : ""}${primary.laminarDeltaMs.toFixed(1)} ms)`
      : null,
  ].filter(Boolean);
  const allWarnings = [
    ...volumeWarnings([
      { fileName: inputs.image[0]?.name || "", assumedUnitsMm: (ser.xyztUnits & 7) === 0 },
      maskVol,
      boneVol,
    ]),
    ...result.warnings,
  ];
  if (allWarnings.length) {
    noteParts.push(allWarnings.join(" "));
  }

  return {
    tables: { metrics: metricsTable, decay_curve: decayCurveTable },
    images,
    details: {
      contrast,
      model,
      dropFirstEcho: result.dropFirstEcho,
      allSortedTimes: result.allSortedTimes,
      fittedTimes: result.fittedTimes,
      maskSource: result.maskSource,
      laminarApplied: result.laminarApplied,
      laminarEquidistantTies: result.laminarEquidistantTies,
      counts: result.counts,
      compartments: result.compartments,
      warnings: allWarnings,
    },
    note: noteParts.join(" · "),
  };
}
