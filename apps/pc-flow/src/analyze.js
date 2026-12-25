import { analyzePcFlow } from "@neurodesk/pc-flow";
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { imageResult, requireGrid } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

const MAX_SAMPLES = 64 * 1024 * 1024;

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
  const unitCode = hdr.xyztUnits & 7;
  const hasValidUnits = unitCode >= 1 && unitCode <= 3;
  const isUnitless = unitCode === 0;
  if ((!hasValidUnits && !isUnitless) || hdr.affineSource === "fallback") {
    throw new Error(
      `${prefix}Physical flow measurements need a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`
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
  return { hdr, dataOffset, hasValidUnits };
}

function inPlanePixelAreaMm2(affine) {
  const a0 = [affine[0][0], affine[1][0], affine[2][0]];
  const a1 = [affine[0][1], affine[1][1], affine[2][1]];
  const cx = a0[1] * a1[2] - a0[2] * a1[1];
  const cy = a0[2] * a1[0] - a0[0] * a1[2];
  const cz = a0[0] * a1[1] - a0[1] * a1[0];
  return Math.hypot(cx, cy, cz);
}

const ROLE_LABELS = { phase: "Phase series", magnitude: "Magnitude series", roiMask: "ROI mask" };

function requireInPlaneGrid(reference, candidate, roleLabel, maxCornerErrorMm = 0.01) {
  if (reference.dims[0] !== candidate.dims[0] || reference.dims[1] !== candidate.dims[1]) {
    throw new Error(
      `${roleLabel} in-plane dimensions (${candidate.dims[0]}×${candidate.dims[1]}) do not match phase series (${reference.dims[0]}×${reference.dims[1]}).`
    );
  }
  const [nx, ny] = reference.dims;
  const corners = [
    [0, 0, 0],
    [nx - 1, 0, 0],
    [0, ny - 1, 0],
    [nx - 1, ny - 1, 0],
  ];
  for (const [i, j, k] of corners) {
    let distSq = 0;
    for (let r = 0; r < 3; r += 1) {
      const p1 =
        reference.affine[r][0] * i + reference.affine[r][1] * j + reference.affine[r][2] * k + reference.affine[r][3];
      const p2 =
        candidate.affine[r][0] * i + candidate.affine[r][1] * j + candidate.affine[r][2] * k + candidate.affine[r][3];
      const diff = p1 - p2;
      if (!Number.isFinite(diff)) {
        throw new Error(`${roleLabel} has a non-finite spatial transform.`);
      }
      distSq += diff * diff;
    }
    const dist = Math.sqrt(distSq);
    if (dist > maxCornerErrorMm) {
      throw new Error(
        `${roleLabel} in-plane spatial grid differs from the phase series (corner displacement ${dist.toFixed(4)} mm > ${maxCornerErrorMm} mm).`
      );
    }
  }
}

async function readPcNifti(file, { kind = "phase", reference = null } = {}) {
  const roleLabel = ROLE_LABELS[kind] ?? kind;
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset, hasValidUnits } = checkGeometry(
    parseNiftiVolumeHeader(raw),
    raw.byteLength,
    file?.name
  );

  const ndim = hdr.dims[0];
  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  let nz = ndim >= 3 ? hdr.dims[3] : 1;
  let frames = ndim >= 4 ? hdr.dims[4] : 1;
  let interpreted3dAsFrames = false;

  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`${roleLabel} has invalid spatial dimensions [${hdr.dims.slice(1, 4).join(", ")}].`);
  }
  if (kind === "roiMask" && reference && frames === 1 && nz > 1) {
    if (nz === reference.frames) {
      frames = nz;
      nz = 1;
      interpreted3dAsFrames = true;
    } else {
      throw new Error(
        `ROI mask has ${nz} slices/frames on dim[3] (with dim[4]=1), which neither is a single-slice static ROI (dim[3]=1) nor matches the phase series frame count (${reference.frames}).`
      );
    }
  }
  if (nz !== 1) {
    throw new Error(`${roleLabel} must be a single-slice 2D cine volume (dim[3]=1, got ${nz}).`);
  }
  for (let d = 5; d <= ndim; d += 1) {
    if (hdr.dims[d] !== 1) {
      throw new Error(`Unsupported higher NIfTI dimension dim[${d}]=${hdr.dims[d]}.`);
    }
  }

  if (kind === "phase" || kind === "magnitude") {
    if (ndim < 4 || !Number.isInteger(frames) || frames < 4) {
      throw new Error(
        `Expected a 4D single-slice cine NIfTI series with at least 4 frames (got dim[0]=${ndim}, dim[4]=${frames}).`
      );
    }
  } else if (kind === "roiMask") {
    if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
      throw new Error(`Unsupported ROI mask dimensionality dim[0]=${ndim}; expected 2D, 3D, or 4D.`);
    }
    if (reference && frames !== 1 && frames !== reference.frames) {
      throw new Error(
        `ROI mask frame count (${frames}) must be 1 (static ROI) or match the phase series (${reference.frames} frames).`
      );
    }
  }

  const dims = [nx, ny, nz];
  const totalSamples = nx * ny * nz * frames;
  if (totalSamples < 1 || totalSamples > MAX_SAMPLES) {
    throw new Error(`NIfTI series (${dims.join("x")}x${frames}) exceeds supported sample limit.`);
  }

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`Unsupported NIfTI scalar datatype code ${hdr.datatype}.`);
  }
  const neededBytes = dataOffset + totalSamples * type.bytes;
  if (neededBytes > raw.byteLength) {
    throw new Error(`Truncated NIfTI voxel payload: expected ${neededBytes} bytes, got ${raw.byteLength}.`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;
  const data = new Float64Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
    const val = (type.bigint ? Number(sample) : sample) * slope + inter;
    if (!Number.isFinite(val)) {
      throw new Error(`The ${kind} NIfTI file contains non-finite values.`);
    }
    data[i] = val;
  }

  const grid = {
    dims,
    frames,
    affine: hdr.affine,
    transforms: hdr.transforms,
    version: hdr.version,
    hasValidUnits,
    fileName: file?.name || "",
    assumedUnitsMm: !hasValidUnits,
    interpreted3dAsFrames,
    data,
  };
  if (reference) {
    if (interpreted3dAsFrames) {
      requireInPlaneGrid(reference, grid, roleLabel);
    } else {
      requireGrid(reference, grid);
    }
    if (kind === "magnitude" && frames !== reference.frames) {
      throw new Error(`Magnitude frame count (${frames}) differs from phase series (${reference.frames}).`);
    }
  }
  return grid;
}

function parseStrictPositiveNumber(raw, label, { optional = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) {
    if (optional) return null;
    throw new Error(`${label} is required.`);
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`${label} ("${text}") must be a valid number.`);
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function fmt(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return Number(v.toFixed(digits));
}

function toIntMask(data) {
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isInteger(v) || v < 0 || v > 65535) {
      throw new Error("ROI label mask must contain integer labels in the range 0–65535.");
    }
    out[i] = v;
  }
  return out;
}

export async function analyze(inputs, params, reportProgress) {
  const phaseFiles = inputs.phase ?? [];
  if (!phaseFiles.length) {
    throw new Error("A 4D single-slice phase-contrast velocity/phase NIfTI series is required.");
  }
  reportProgress?.(0.1, "Reading phase series…");
  const phaseVol = await readPcNifti(phaseFiles[0], { kind: "phase" });

  let magVol = null;
  if (inputs.magnitude?.length) {
    reportProgress?.(0.25, "Reading magnitude series…");
    magVol = await readPcNifti(inputs.magnitude[0], { kind: "magnitude", reference: phaseVol });
  }

  let roiMask = null;
  let isDynamicRoi = false;
  let unitlessRoiNote = null;
  let roiVol = null;
  let dynamic3dRoiNote = null;
  if (inputs.mask?.length) {
    reportProgress?.(0.35, "Reading vessel ROI mask…");
    roiVol = await readPcNifti(inputs.mask[0], { kind: "roiMask", reference: phaseVol });
    roiMask = toIntMask(roiVol.data);
    isDynamicRoi = roiVol.frames === phaseVol.frames;
    if (!roiVol.hasValidUnits) {
      unitlessRoiNote = roiVol.interpreted3dAsFrames
        ? "ROI mask had xyzt_units=0; in-plane affine matched phase series in mm within 0.01 mm."
        : "ROI mask had xyzt_units=0; affine matched phase series in mm within 1e-4 mm.";
    }
    if (roiVol.interpreted3dAsFrames) {
      dynamic3dRoiNote = `Interpreted 3D ROI mask (${roiVol.dims[0]}×${roiVol.dims[1]}×${roiVol.frames}) as ${roiVol.frames} dynamic 2D frames matching the phase series.`;
    }
  }

  const ioWarnings = [];
  const unitlessPrimary = [phaseVol, magVol].filter((v) => v?.assumedUnitsMm);
  if (unitlessPrimary.length) {
    const names = unitlessPrimary.map((v) => v.fileName).filter(Boolean);
    ioWarnings.push(
      names.length
        ? `Spatial units unspecified (xyzt_units=0) in ${names.join(", ")}; assumed millimetres.`
        : "Spatial units unspecified (xyzt_units=0); assumed millimetres."
    );
  }

  const phaseEncoding = params.phaseEncoding ?? "cm_s";
  const unwrapAliasing = String(params.unwrapAliasing ?? "off") === "on";
  const backgroundOrder = params.backgroundOrder ?? "linear";
  const vencCmS = parseStrictPositiveNumber(params.vencCmS, "VENC (cm/s)", { optional: false });
  const rrIntervalMs = parseStrictPositiveNumber(params.rrIntervalMs ?? "1000", "Assumed RR interval (ms)");
  const vesselThresholdPct = parseStrictPositiveNumber(params.vesselThresholdPct ?? "15", "Vessel threshold (%)");
  const minVesselAreaMm2 = parseStrictPositiveNumber(params.minVesselAreaMm2 ?? "4", "Minimum vessel area (mm²)");

  const [nx, ny] = phaseVol.dims;
  const nt = phaseVol.frames;
  const pixelAreaMm2 = inPlanePixelAreaMm2(phaseVol.affine);

  reportProgress?.(0.55, "Quantifying blood flow…");
  const res = analyzePcFlow({
    rawPhase: phaseVol.data,
    magnitude: magVol ? magVol.data : null,
    roiMask,
    isDynamicRoi,
    nx,
    ny,
    nt,
    pixelAreaMm2,
    phaseEncoding,
    vencCmS,
    backgroundOrder,
    unwrapAliasing,
    rrIntervalMs,
    vesselThresholdPct,
    minVesselAreaMm2,
  });

  reportProgress?.(0.85, "Building tables and maps…");
  const summaryColumns = [
    "vessel",
    "direction",
    "roi_source",
    "mean_flow_ml_min",
    "mean_area_mm2",
    "net_stroke_vol_ml",
    "pos_stroke_vol_ml",
    "neg_stroke_vol_ml",
    "bidirectional_pct",
    "flow_weighted_vel_cm_s",
    "frame_mean_vel_cm_s",
    "peak_pos_vel_cm_s",
    "peak_neg_vel_cm_s",
    "peak_speed_cm_s",
    "flow_pi",
    "flow_ri",
    "bg_offset_cm_s",
    "unwrap_loop_fail_px",
    "assumed_rr_ms",
  ];
  const summaryRows = res.vessels.map((v) => [
    v.labelName,
    v.dominantDirection,
    res.maskSource,
    fmt(v.meanFlowMlMin, 3),
    fmt(v.meanAreaMm2, 3),
    fmt(v.netStrokeVolumeMl, 4),
    fmt(v.positiveStrokeVolumeMl, 4),
    fmt(v.negativeStrokeVolumeMl, 4),
    fmt(v.bidirectionalFractionPct, 2),
    fmt(v.flowWeightedMeanVelCmS, 3),
    fmt(v.timeAvgSpatialMeanVelCmS, 3),
    fmt(v.peakPositiveVelocityCmS, 3),
    fmt(v.peakNegativeVelocityCmS, 3),
    fmt(v.peakSpeedCmS, 3),
    fmt(v.flowPulsatilityIndex, 4),
    fmt(v.flowResistiveIndex, 4),
    fmt(v.meanBackgroundOffsetCmS, 4),
    v.loopFailedPixelsInRoi,
    fmt(v.rrIntervalMs, 1),
  ]);

  const waveformColumns = [
    "vessel",
    "frame",
    "time_ms",
    "flow_ml_min",
    "area_mm2",
    "mean_velocity_cm_s",
    "peak_pos_velocity_cm_s",
    "peak_neg_velocity_cm_s",
    "peak_speed_cm_s",
    "pixel_count",
  ];
  const waveformRows = [];
  for (const v of res.vessels) {
    const wf = v.waveform;
    for (let t = 0; t < nt; t += 1) {
      waveformRows.push([
        v.labelName,
        wf.frame[t],
        fmt(wf.timeMs[t], 2),
        fmt(wf.flowMlMin[t], 4),
        fmt(wf.areaMm2[t], 4),
        fmt(wf.meanVelocityCmS[t], 4),
        fmt(wf.peakPositiveVelocityCmS[t], 4),
        fmt(wf.peakNegativeVelocityCmS[t], 4),
        fmt(wf.peakSpeedCmS[t], 4),
        wf.pixelCount[t],
      ]);
    }
  }

  const lead = res.vessels[0];
  const plots = [
    {
      title: `Cardiac Flow Waveform (${lead.labelName}, mL/min)`,
      kind: "line",
      labels: lead.waveform.timeMs.map((ms) => `${Math.round(ms)} ms`),
      values: lead.waveform.flowMlMin.map((q) => Number(q.toFixed(2))),
    },
  ];
  if (res.vessels.length > 1) {
    plots.push({
      title: "Mean Flow by Vessel (mL/min)",
      kind: "bar",
      labels: res.vessels.map((v) => v.labelName),
      values: res.vessels.map((v) => Number(v.meanFlowMlMin.toFixed(2))),
    });
  }

  const metricsTable = {
    ...table("Vessel Flow Summary", summaryColumns, summaryRows),
    plots,
  };
  const waveformsTable = table("Cardiac Flow Waveforms", waveformColumns, waveformRows);

  const outGrid = {
    dims: [nx, ny, 1],
    affine: phaseVol.affine,
    transforms: phaseVol.transforms,
    version: phaseVol.version,
  };

  const images = {
    mean_velocity: imageResult("Mean velocity (cm/s)", outGrid, res.maps.meanVelocityMap),
    peak_speed: imageResult("Peak speed (cm/s)", outGrid, res.maps.peakSpeedMap),
    background_offset: imageResult("Background offset (cm/s)", outGrid, res.maps.backgroundOffsetMap),
    lumen_mask: imageResult("Vessel lumen mask", outGrid, res.maps.lumenMaskMap, true),
  };

  const bgNote =
    res.background.appliedOrder === "none"
      ? "BG correction off"
      : `BG ${res.background.appliedOrder} (${res.background.staticPixelCount} static px, max ROI SE ${fmt(res.background.maxPredSeCmS, 3)} cm/s)`;
  const allWarnings = [...ioWarnings, ...res.warnings];
  const notes = [
    `Quantified ${res.vessels.length} vessel(s) across ${nt} cardiac frames (${bgNote}).`,
    `Lead ${lead.labelName}: mean flow ${fmt(lead.meanFlowMlMin, 2)} mL/min, area ${fmt(lead.meanAreaMm2, 2)} mm², peak speed ${fmt(lead.peakSpeedCmS, 2)} cm/s.`,
    ...allWarnings,
  ];
  if (dynamic3dRoiNote) notes.push(dynamic3dRoiNote);
  if (unitlessRoiNote) notes.push(unitlessRoiNote);

  reportProgress?.(1, "Complete");
  return {
    tables: {
      metrics: metricsTable,
      waveforms: waveformsTable,
    },
    images,
    plot: plots[0] ?? null,
    details: {
      phaseEncoding,
      vencCmS,
      rrIntervalMs,
      pixelAreaMm2,
      maskSource: res.maskSource,
      background: res.background,
      unwrap: res.unwrap,
      detection: res.detection,
      warnings: allWarnings,
      unitlessRoiMatched: Boolean(unitlessRoiNote),
    },
    note: notes.join(" "),
  };
}
