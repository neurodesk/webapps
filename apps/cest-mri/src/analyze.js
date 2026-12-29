import { analyzeCestVolume } from "@neurodesk/cest-mri";
import { requireGrid, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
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

function validateNiftiHeaderCommon(bytes, header, roleLabel) {
  if (header.version !== 1) {
    throw new Error(`${roleLabel} must be a NIfTI-1 file.`);
  }
  const bytesPerVoxel = NIFTI_DATATYPE_BYTES[header.datatype];
  if (!bytesPerVoxel) {
    throw new Error(`Unsupported NIfTI datatype ${header.datatype} in ${roleLabel}.`);
  }
  const voxOffset = header.voxOffset;
  if (!Number.isFinite(voxOffset) || !Number.isInteger(voxOffset) || voxOffset < 352) {
    throw new Error(`${roleLabel} has an invalid single-file vox_offset (< 352).`);
  }
  const unit = header.xyztUnits & 7;
  if (unit > 3 || header.affineSource === "fallback") {
    throw new Error(`${roleLabel} requires a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`);
  }
  if (
    header.affine.flat().some((x) => !Number.isFinite(x)) ||
    Math.abs(affineDeterminant3(header.affine)) < 1e-12
  ) {
    throw new Error(`Invalid spatial transform in ${roleLabel}.`);
  }
  return bytesPerVoxel;
}

async function readPrimary4dVolume(file) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const bytesPerVoxel = validateNiftiHeaderCommon(bytes, header, "CEST Z-spectrum series");

  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 4 || ndim > 7) {
    throw new Error(`CEST Z-spectrum series must be 4D (found dim[0]=${ndim}).`);
  }
  if (ndim >= 5 && header.dims.slice(5, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error("CEST Z-spectrum series cannot have trailing dimensions > 1.");
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  const nt = header.dims[4];
  if (
    !Number.isInteger(nx) ||
    nx < 1 ||
    !Number.isInteger(ny) ||
    ny < 1 ||
    !Number.isInteger(nz) ||
    nz < 1 ||
    !Number.isInteger(nt) ||
    nt < 6
  ) {
    throw new Error(
      `Unsupported 4D CEST dimensions: ${nx}x${ny}x${nz}x${nt} (requires at least 6 frames).`
    );
  }
  const expectedVoxels = nx * ny * nz * nt;
  if (header.voxOffset + expectedVoxels * bytesPerVoxel > bytes.byteLength) {
    throw new Error("CEST Z-spectrum NIfTI payload is truncated.");
  }
  const { data } = readNiftiFrames(bytes);
  if (data.length !== expectedVoxels) {
    throw new Error(
      `CEST Z-spectrum payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}x${nt}).`
    );
  }
  return {
    ...header,
    dims: [nx, ny, nz],
    frames: nt,
    data,
    fileName: file?.name || "",
    assumedUnitsMm: (header.xyztUnits & 7) === 0,
  };
}

async function readCompanion3dVolume(file, reference, roleLabel, { requireAllFinite = false } = {}) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const bytesPerVoxel = validateNiftiHeaderCommon(bytes, header, roleLabel);

  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality dim[0]=${ndim} in ${roleLabel}; expected 2D or 3D.`);
  }
  if (ndim >= 4 && header.dims.slice(4, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error(`${roleLabel} must be a single 3D volume (trailing dimensions must equal 1).`);
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = ndim === 2 ? 1 : header.dims[3];
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Unsupported ${roleLabel} dimensions: ${nx}x${ny}x${nz}.`);
  }
  if (header.voxOffset + nx * ny * nz * bytesPerVoxel > bytes.byteLength) {
    throw new Error(`${roleLabel} payload is truncated.`);
  }
  const { data } = readNiftiFrames(bytes);
  if (data.length !== nx * ny * nz) {
    throw new Error(`${roleLabel} payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}).`);
  }
  if (requireAllFinite && !data.every(Number.isFinite)) {
    throw new Error(`${roleLabel} contains non-finite values.`);
  }
  const vol = {
    ...header,
    dims: [nx, ny, nz],
    data,
    fileName: file?.name || "",
    assumedUnitsMm: (header.xyztUnits & 7) === 0,
  };
  if (reference) requireGrid(reference, vol);
  return vol;
}

function fmt(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return Number(v.toFixed(digits));
}

export async function analyze(inputs, params, reportProgress) {
  const ser = await readPrimary4dVolume(inputs.image[0]);
  const [nx, ny, nz] = ser.dims;
  const nt = ser.frames;

  const analysisMode = params.analysisMode ?? "asymmetry";
  const b0Method = params.b0Method ?? "smoothing_spline";
  const lorentzianModel = params.lorentzianModel ?? "4pool";
  const offsetsPpm = params.offsetsPpm ?? "";
  const targetOffsetPpm = Number(params.targetOffsetPpm ?? 3.5);
  const m0OffsetMinPpm = Number(params.m0OffsetMinPpm ?? 200);
  const smoothingParam = Number(params.smoothingParam ?? 0.95);
  const b0SearchRangePpm = Number(params.b0SearchRangePpm ?? 1.0);
  const maskThresholdPct = Number(params.maskThresholdPct ?? 20);

  let b0Vol = null;
  if (b0Method === "external") {
    if (!inputs.b0map?.length) {
      throw new Error('External B0 map (ppm) is required when B0 correction is set to "External B0 map".');
    }
    b0Vol = await readCompanion3dVolume(inputs.b0map[0], ser, "External B0 map", { requireAllFinite: false });
  }

  let maskVol = null;
  if (inputs.mask?.length) {
    maskVol = await readCompanion3dVolume(inputs.mask[0], ser, "ROI label mask", { requireAllFinite: true });
    const roiIds = checkLabels(maskVol.data);
    if (!roiIds.length) {
      throw new Error("The supplied ROI mask contains no nonzero labels.");
    }
  }

  const result = analyzeCestVolume(
    {
      data: ser.data,
      dims: [nx, ny, nz, nt],
      b0Map: b0Vol ? b0Vol.data : null,
      mask: maskVol ? maskVol.data : null,
    },
    {
      analysisMode,
      b0Method,
      lorentzianModel,
      offsetsPpm,
      targetOffsetPpm,
      m0OffsetMinPpm,
      smoothingParam,
      b0SearchRangePpm,
      maskThresholdPct,
      onProgress: (frac) => {
        if (typeof reportProgress === "function") reportProgress(Math.round(frac * 100));
      },
    }
  );

  const isAsym = analysisMode === "asymmetry";
  const is4Pool = !isAsym && lorentzianModel === "4pool";

  const columns = isAsym
    ? [
        "region",
        "mask_voxels",
        "valid_voxels",
        "rex_valid_voxels",
        "mtr_asym_median_pct",
        "mtr_asym_mean_pct",
        "mtr_asym_sd_pct",
        "mtr_asym_iqr_pct",
        "mtr_rex_median_pct",
        "mtr_rex_mean_pct",
        "b0_median_ppm",
        "b0_iqr_ppm",
        "z_target_median",
      ]
    : [
        "region",
        "mask_voxels",
        "valid_voxels",
        "rex_valid_voxels",
        "amide_median_pct",
        "amide_mean_pct",
        "noe_median_pct",
        "noe_mean_pct",
        ...(is4Pool ? ["mt_median_pct", "mt_mean_pct"] : []),
        "mtr_rex_amide_median_pct",
        "mtr_asym_3p5_median_pct",
        "b0_median_ppm",
        "water_fwhm_median_ppm",
        "fit_rmse_median",
      ];

  const rows = result.roiSummary.map((r) =>
    isAsym
      ? [
          r.region,
          r.maskVoxels,
          r.validVoxels,
          r.rexValidVoxels,
          fmt(r.mtrAsymMedianPct, 3),
          fmt(r.mtrAsymMeanPct, 3),
          fmt(r.mtrAsymSdPct, 3),
          fmt(r.mtrAsymIqrPct, 3),
          fmt(r.mtrRexMedianPct, 3),
          fmt(r.mtrRexMeanPct, 3),
          fmt(r.b0MedianPpm, 4),
          fmt(r.b0IqrPpm, 4),
          fmt(r.zTargetMedian, 4),
        ]
      : [
          r.region,
          r.maskVoxels,
          r.validVoxels,
          r.rexValidVoxels,
          fmt(r.amideMedianPct, 3),
          fmt(r.amideMeanPct, 3),
          fmt(r.noeMedianPct, 3),
          fmt(r.noeMeanPct, 3),
          ...(is4Pool ? [fmt(r.mtMedianPct, 3), fmt(r.mtMeanPct, 3)] : []),
          fmt(r.mtrRexAmideMedianPct, 3),
          fmt(r.mtrAsymMedianPct, 3),
          fmt(r.b0MedianPpm, 4),
          fmt(r.waterFwhmMedianPpm, 3),
          fmt(r.fitRmseMedian, 5),
        ]
  );

  const zLabels = result.zSpectrum.offsetsPpm.map((w) => `${w} ppm`);
  const asymLabels = result.mtrAsymSpectrum.offsetsPpm.map((w) => `${w} ppm`);
  const plots = [
    {
      title: `Mean B0-Corrected Z-Spectrum (n=${result.diagnostics.validVoxels} voxels)`,
      kind: "line",
      labels: zLabels,
      values: result.zSpectrum.meanZ.map((v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : Number.NaN)),
    },
    {
      title: `Mean MTRasym Spectrum (%)`,
      kind: "line",
      labels: asymLabels,
      values: result.mtrAsymSpectrum.meanMtrAsymPct.map((v) =>
        Number.isFinite(v) ? Number(v.toFixed(3)) : Number.NaN
      ),
    },
  ];
  if (!isAsym && result.zSpectrum.meanFitZ) {
    plots.splice(1, 0, {
      title: `Mean ${lorentzianModel} Lorentzian Fit Z-Spectrum`,
      kind: "line",
      labels: zLabels,
      values: result.zSpectrum.meanFitZ.map((v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : Number.NaN)),
    });
  }

  const modeLabel = isAsym
    ? `MTRasym / MTRrex at ${targetOffsetPpm} ppm`
    : `${lorentzianModel === "4pool" ? "4-pool" : "3-pool"} Lorentzian fit`;
  const b0Label =
    b0Method === "smoothing_spline"
      ? `csaps (p=${smoothingParam})`
      : b0Method === "lorentzian_water"
        ? "water Lorentzian B0"
        : b0Method === "external"
          ? "external B0 map"
          : "uncorrected B0";

  const metricsTable = {
    ...table(`CEST-MRI — ${modeLabel} (${b0Label})`, columns, rows),
    plots,
  };

  // Build paired spectrum CSV table
  const asymByOffset = new Map(
    result.mtrAsymSpectrum.offsetsPpm.map((w, i) => [
      w,
      {
        val: result.mtrAsymSpectrum.meanMtrAsymPct[i],
        count: result.mtrAsymSpectrum.validCounts[i],
      },
    ])
  );
  const specCols = isAsym
    ? ["offset_ppm", "mean_z_corr", "z_valid_voxels", "mean_mtr_asym_pct", "asym_valid_voxels"]
    : ["offset_ppm", "mean_z_corr", "mean_lorentzian_fit_z", "z_valid_voxels", "mean_mtr_asym_pct", "asym_valid_voxels"];
  const specRows = result.zSpectrum.offsetsPpm.map((w, i) => {
    const a = asymByOffset.get(w);
    return isAsym
      ? [
          w,
          fmt(result.zSpectrum.meanZ[i], 5),
          result.zSpectrum.validCounts[i],
          a ? fmt(a.val, 4) : "",
          a ? a.count : "",
        ]
      : [
          w,
          fmt(result.zSpectrum.meanZ[i], 5),
          fmt(result.zSpectrum.meanFitZ?.[i], 5),
          result.zSpectrum.validCounts[i],
          a ? fmt(a.val, 4) : "",
          a ? a.count : "",
        ];
  });
  const spectraTable = table("Mean B0-corrected Z-spectrum and MTRasym curve", specCols, specRows);

  const images = isAsym
    ? {
        mtr_asym_pct: imageResult(`MTRasym at ${targetOffsetPpm} ppm (%)`, ser, result.maps.mtrAsymPct),
        mtr_rex_pct: imageResult(`MTRrex at ${targetOffsetPpm} ppm (%)`, ser, result.maps.mtrRexPct),
        b0_ppm: imageResult("B0 Shift Map (ppm)", ser, result.maps.b0Ppm),
        z_target: imageResult(`Z_corr(${targetOffsetPpm} ppm)`, ser, result.maps.zTarget),
        m0: imageResult("M0 Reference", ser, result.maps.m0),
      }
    : {
        amide_amp_pct: imageResult("Amide Lorentzian Amplitude (%)", ser, result.maps.amideAmpPct),
        noe_amp_pct: imageResult("rNOE Lorentzian Amplitude (%)", ser, result.maps.noeAmpPct),
        ...(is4Pool ? { mt_amp_pct: imageResult("Semisolid MT Amplitude (%)", ser, result.maps.mtAmpPct) } : {}),
        mtr_rex_amide_pct: imageResult("Spillover-Corrected MTRrex Amide (%)", ser, result.maps.mtrRexAmidePct),
        mtr_asym_pct: imageResult("MTRasym at 3.5 ppm (%)", ser, result.maps.mtrAsymPct),
        b0_ppm: imageResult("B0 Shift Map (ppm)", ser, result.maps.b0Ppm),
        water_fwhm_ppm: imageResult("Water FWHM (ppm)", ser, result.maps.waterFwhmPpm),
        fit_rmse: imageResult("Lorentzian Fit RMSE", ser, result.maps.fitRmse),
        m0: imageResult("M0 Reference", ser, result.maps.m0),
      };

  const w0 = result.roiSummary[0];
  const noteParts = isAsym
    ? [
        `${modeLabel} · ${b0Label}`,
        `${result.diagnostics.validVoxels}/${result.diagnostics.maskedVoxels} valid voxels`,
        `median MTRasym = ${w0.mtrAsymMedianPct.toFixed(2)}%`,
        Number.isFinite(w0.mtrRexMedianPct) ? `MTRrex = ${w0.mtrRexMedianPct.toFixed(2)}%` : null,
        `ΔB0 = ${w0.b0MedianPpm.toFixed(3)} ppm`,
      ].filter(Boolean)
    : [
        `${modeLabel} · ${b0Label}`,
        `${result.diagnostics.validVoxels}/${result.diagnostics.maskedVoxels} valid voxels`,
        `median Amide = ${w0.amideMedianPct.toFixed(2)}%`,
        `rNOE = ${w0.noeMedianPct.toFixed(2)}%`,
        is4Pool ? `MT = ${w0.mtMedianPct.toFixed(2)}%` : null,
        `RMSE = ${w0.fitRmseMedian.toFixed(4)}`,
      ].filter(Boolean);

  const ioWarnings = [];
  const unitlessVols = [ser, b0Vol, maskVol].filter((v) => v?.assumedUnitsMm);
  if (unitlessVols.length) {
    const names = unitlessVols.map((v) => v.fileName).filter(Boolean);
    ioWarnings.push(
      names.length
        ? `Spatial units unspecified (xyzt_units=0) in ${names.join(", ")}; assumed millimetres.`
        : "Spatial units unspecified (xyzt_units=0); assumed millimetres."
    );
  }
  const allWarnings = [...ioWarnings, ...result.warnings];
  if (allWarnings.length) {
    noteParts.push(allWarnings.join(" "));
  }

  return {
    tables: { metrics: metricsTable, spectra: spectraTable },
    images,
    details: {
      analysisMode,
      b0Method,
      lorentzianModel: isAsym ? null : lorentzianModel,
      parameters: {
        analysisMode,
        b0Method,
        offsetsPpm,
        m0OffsetMinPpm,
        ...(isAsym ? { targetOffsetPpm } : { lorentzianModel }),
        smoothingParam,
        ...(b0Method === "smoothing_spline" || b0Method === "lorentzian_water" || !isAsym
          ? { b0SearchRangePpm }
          : {}),
        ...(!maskVol ? { maskThresholdPct } : {}),
      },
      diagnostics: result.diagnostics,
      roiSummary: result.roiSummary,
      warnings: allWarnings,
    },
    note: noteParts.join(" · "),
  };
}
