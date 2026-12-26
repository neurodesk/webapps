import { analyzeLungCtVolume } from "@neurodesk/lung-ct-densitometry";
import { requireGrid, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader, affineDeterminant3 } from "@neurodesk/webapp-components/file-io/nifti-volume";

const SCALAR_TYPES = {
  2: { bytes: 1, method: "getUint8", int16Native: false },
  4: { bytes: 2, method: "getInt16", int16Native: true },
  8: { bytes: 4, method: "getInt32", int16Native: false },
  16: { bytes: 4, method: "getFloat32", int16Native: false },
  64: { bytes: 8, method: "getFloat64", int16Native: false },
  256: { bytes: 1, method: "getInt8", int16Native: false },
  512: { bytes: 2, method: "getUint16", int16Native: false },
  768: { bytes: 4, method: "getUint32", int16Native: false },
};

// Valid NIfTI-1/2 spatial unit codes (xyzt_units & 7): 1=meter, 2=mm, 3=micron.
// Note: parseNiftiVolumeHeader already converts header.affine from m/µm into mm!
async function readCtOrMaskNifti(file, roleLabel, { requireAllFinite = false, reference = null } = {}) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  if (header.version !== 1 && header.version !== 2) {
    throw new Error(`${roleLabel} must be a NIfTI-1 or NIfTI-2 file.`);
  }
  const type = SCALAR_TYPES[header.datatype];
  if (!type) {
    throw new Error(`Unsupported NIfTI datatype ${header.datatype} in ${roleLabel}.`);
  }
  const minOffset = header.version === 2 ? 544 : 352;
  const voxOffset = header.voxOffset;
  if (!Number.isFinite(voxOffset) || !Number.isInteger(voxOffset) || voxOffset < minOffset) {
    throw new Error(`${roleLabel} has an invalid single-file vox_offset (< ${minOffset}).`);
  }
  const unitCode = header.xyztUnits & 7;
  if (unitCode > 3 || header.affineSource === "fallback") {
    throw new Error(`${roleLabel} requires a coded NIfTI affine and spatial units (mm, m, or µm).`);
  }
  const assumedMillimetres = unitCode === 0;
  const affineMm = header.affine;
  if (affineMm.flat().some((v) => !Number.isFinite(v)) || Math.abs(affineDeterminant3(affineMm)) < 1e-12) {
    throw new Error(`Invalid or singular spatial affine in ${roleLabel}.`);
  }

  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3 || ndim > 7) {
    throw new Error(`${roleLabel} must be a 3D volume (found dim[0]=${ndim}).`);
  }
  if (ndim >= 4 && header.dims.slice(4, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error(`${roleLabel} must be a single 3D volume (trailing dimensions must equal 1).`);
  }

  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nz) || nz < 2) {
    throw new Error(`Unsupported ${roleLabel} dimensions: ${nx}x${ny}x${nz}.`);
  }

  const nVoxels = nx * ny * nz;
  if (nVoxels > 128 * 1024 * 1024) {
    throw new Error(`${roleLabel} (${nx}x${ny}x${nz}) exceeds the 128M-voxel browser memory limit.`);
  }
  if (voxOffset + nVoxels * type.bytes > bytes.byteLength) {
    throw new Error(`${roleLabel} voxel payload is truncated.`);
  }

  const view = bytes instanceof ArrayBuffer
    ? new DataView(bytes)
    : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const useScale = Number.isFinite(header.sclSlope) && header.sclSlope !== 0;
  const slope = useScale ? header.sclSlope : 1;
  const inter = useScale && Number.isFinite(header.sclInter) ? header.sclInter : 0;

  // Keep native Int16Array for unscaled int16 CT (halves peak memory on 512x512x200 scans),
  // Float64Array for float64 inputs OR non-trivially scaled inputs (so scaled HU values never
  // cross strict CIP thresholds via Float32 rounding), else Float32Array.
  const hasScaling = slope !== 1 || inter !== 0;
  let data;
  if (type.int16Native && !hasScaling) {
    data = new Int16Array(nVoxels);
    for (let i = 0; i < nVoxels; i++) {
      data[i] = view.getInt16(voxOffset + i * 2, header.littleEndian);
    }
  } else if (header.datatype === 64 || (hasScaling && nVoxels <= 64 * 1024 * 1024)) {
    data = new Float64Array(nVoxels);
    for (let i = 0; i < nVoxels; i++) {
      data[i] = view[type.method](voxOffset + i * type.bytes, header.littleEndian) * slope + inter;
    }
  } else {
    data = new Float32Array(nVoxels);
    for (let i = 0; i < nVoxels; i++) {
      data[i] = view[type.method](voxOffset + i * type.bytes, header.littleEndian) * slope + inter;
    }
  }

  if (requireAllFinite) {
    for (let i = 0; i < nVoxels; i++) {
      if (!Number.isFinite(data[i])) {
        throw new Error(`${roleLabel} contains non-finite values.`);
      }
    }
  }

  const vol = {
    ...header,
    dims: [nx, ny, nz],
    affine: affineMm,
    assumedMillimetres,
    data,
  };
  if (reference) requireGrid(reference, vol);
  return vol;
}

function fmt(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return Number(v.toFixed(digits));
}

export async function analyze(inputs, params, reportProgress) {
  const ct = await readCtOrMaskNifti(inputs.image[0], "Lung CT volume", { requireAllFinite: false });
  let maskVol = null;
  if (inputs.mask?.length) {
    maskVol = await readCtOrMaskNifti(inputs.mask[0], "Lung label mask", {
      requireAllFinite: true,
      reference: ct,
    });
    const roiIds = checkLabels(maskVol.data);
    if (!roiIds.length) {
      throw new Error("The supplied lung mask contains no positive integer labels.");
    }
  }

  const aerationPreset = params.aerationPreset ?? "clinical_gattinoni";
  const hyperHu = Number(params.hyperHu ?? -900);
  const normUpperHu = Number(params.normUpperHu ?? -500);
  const nonAeratedHu = Number(params.nonAeratedHu ?? -100);
  const autoUpperHu = Number(params.autoUpperHu ?? -200);
  const autoLowerHu = Number(params.autoLowerHu ?? -1050);
  const fillHoles2d = params.fillHoles2d ?? "yes";
  const minSecondComponentRatio = Number(params.minSecondComponentRatio ?? 0.35);

  const result = analyzeLungCtVolume(
    {
      data: ct.data,
      dims: ct.dims,
      affine: ct.affine,
      mask: maskVol ? maskVol.data : null,
    },
    {
      aerationPreset,
      hyperHu,
      normUpperHu,
      nonAeratedHu,
      autoUpperHu,
      autoLowerHu,
      fillHoles2d,
      minSecondComponentRatio,
      onProgress: (frac) => {
        if (typeof reportProgress === "function") reportProgress(Math.round(frac * 100));
      },
    }
  );

  const columns = [
    "region",
    "voxels",
    "volume_ml",
    "mass_g",
    "air_volume_ml",
    "tissue_volume_ml",
    "gas_fraction_pct",
    "mean_hu",
    "sd_hu",
    "median_hu",
    "perc15_hu",
    "pd15_unadj_g_l",
    "perc10_hu",
    "skewness",
    "kurtosis",
    "laa950_pct",
    "laa910_pct",
    "laa856_pct",
    "haa700_pct",
    "haa600_pct",
    "haa500_pct",
    "haa250_pct",
    "hyperinflated_pct",
    "normally_aerated_pct",
    "poorly_aerated_pct",
    "non_aerated_pct",
  ];

  const rows = result.roiSummary.map((r) => [
    r.region,
    r.voxelCount,
    fmt(r.volumeMl, 4),
    fmt(r.massG, 4),
    fmt(r.airVolumeMl, 4),
    fmt(r.tissueVolumeMl, 4),
    fmt(r.gasFractionPct, 2),
    fmt(r.meanHu, 2),
    fmt(r.sdHu, 2),
    fmt(r.medianHu, 2),
    fmt(r.perc15Hu, 2),
    fmt(r.pd15UnadjGL, 2),
    fmt(r.perc10Hu, 2),
    fmt(r.skewness, 4),
    fmt(r.kurtosis, 4),
    fmt(r.laa950Pct, 3),
    fmt(r.laa910Pct, 3),
    fmt(r.laa856Pct, 3),
    fmt(r.haa700Pct, 3),
    fmt(r.haa600Pct, 3),
    fmt(r.haa500Pct, 3),
    fmt(r.haa250Pct, 3),
    fmt(r.hyperinflatedPct, 2),
    fmt(r.normallyAeratedPct, 2),
    fmt(r.poorlyAeratedPct, 2),
    fmt(r.nonAeratedPct, 2),
  ]);

  const w0 = result.roiSummary[0];
  const histInterior = result.histogram.bins.filter((b) => !b.isUnderflow && !b.isOverflow);
  const plots = [
    {
      title: `Whole-Lung HU Density Histogram (10 HU bins, n=${w0.voxelCount.toLocaleString()} voxels)`,
      kind: "line",
      labels: histInterior.map((b) => `${b.huCenter} HU`),
      values: histInterior.map((b) => Number(b.fractionPct.toFixed(3))),
    },
    {
      title: `Aeration Compartments (% Volume — ${result.thresholds.label})`,
      kind: "bar",
      labels: [
        `Hyper (<${result.thresholds.hyperHu})`,
        `Normal (${result.thresholds.hyperHu}..${result.thresholds.normUpperHu})`,
        `Poor (${result.thresholds.normUpperHu}..${result.thresholds.nonAeratedHu})`,
        `Non-aerated (>=${result.thresholds.nonAeratedHu})`,
      ],
      values: [
        Number(w0.hyperinflatedPct.toFixed(2)),
        Number(w0.normallyAeratedPct.toFixed(2)),
        Number(w0.poorlyAeratedPct.toFixed(2)),
        Number(w0.nonAeratedPct.toFixed(2)),
      ],
    },
  ];

  const maskModeLabel = result.diagnostics.autoSegmented
    ? "preliminary automatic threshold mask"
    : "supplied anatomical mask";

  const metricsTable = {
    ...table(`Lung CT Densitometry — ${result.thresholds.label} (${maskModeLabel})`, columns, rows),
    plots,
  };

  const histColumns = [
    "hu_bin",
    "hu_start",
    "hu_end",
    "hu_center",
    "voxel_count",
    "volume_ml",
    "fraction_pct",
    "cumulative_pct",
  ];
  const histRows = result.histogram.bins.map((b) => [
    b.label,
    Number.isFinite(b.huStart) ? b.huStart : "-Inf",
    Number.isFinite(b.huEnd) ? b.huEnd : "+Inf",
    b.huCenter,
    b.voxelCount,
    fmt(b.volumeMl, 6),
    fmt(b.fractionPct, 4),
    fmt(b.cumulativePct, 4),
  ]);
  const histogramTable = table("Whole-lung 10-HU density histogram (including underflow/overflow)", histColumns, histRows);

  const images = {
    aeration_map: imageResult("Aeration Compartments (1=Hyper, 2=Normal, 3=Poor, 4=Non-aerated)", ct, result.maps.aerationMap, true),
    air_fraction_map: imageResult("Gattinoni Air Fraction (0–1)", ct, result.maps.airFractionMap),
    lung_mask: imageResult(
      result.diagnostics.autoSegmented ? "Preliminary Automatic Lung Mask" : "Analyzed Lung Mask",
      ct,
      result.maps.lungMask,
      true
    ),
  };

  const ioWarnings = [];
  if (ct.assumedMillimetres) {
    ioWarnings.push("Lung CT volume header did not declare spatial units (xyzt_units=0); assumed millimetres.");
  }
  if (maskVol?.assumedMillimetres) {
    ioWarnings.push("Lung label mask header did not declare spatial units (xyzt_units=0); assumed millimetres.");
  }
  const allWarnings = [...ioWarnings, ...result.warnings];

  const noteParts = [
    result.thresholds.label,
    maskModeLabel,
    `Volume = ${w0.volumeMl.toFixed(3)} mL`,
    `Mass = ${w0.massG.toFixed(3)} g`,
    `MLD = ${w0.meanHu.toFixed(1)} HU`,
    `Perc15 = ${w0.perc15Hu.toFixed(1)} HU`,
    `LAA-950 = ${w0.laa950Pct.toFixed(2)}%`,
    `Gas = ${w0.gasFractionPct.toFixed(1)}%`,
  ];
  if (allWarnings.length) {
    noteParts.push(allWarnings.join(" "));
  }

  return {
    tables: { metrics: metricsTable, histogram: histogramTable },
    images,
    details: {
      parameters: {
        aerationPreset,
        ...(aerationPreset === "custom" ? { hyperHu, normUpperHu, nonAeratedHu } : {}),
        ...(!maskVol ? { autoUpperHu, autoLowerHu, fillHoles2d, minSecondComponentRatio } : {}),
      },
      thresholds: result.thresholds,
      diagnostics: {
        ...result.diagnostics,
        assumedMillimetres: Boolean(ct.assumedMillimetres || maskVol?.assumedMillimetres),
      },
      roiSummary: result.roiSummary,
      warnings: allWarnings,
    },
    note: noteParts.join(" · "),
  };
}
