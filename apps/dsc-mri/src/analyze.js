import { analyzeDscVolume } from "@neurodesk/dsc-mri";
import { series, requireGrid, checkLabels, voxelSize, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";
import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader, affineDeterminant3 } from "@neurodesk/webapp-components/file-io/nifti-volume";

const NIFTI_DATATYPE_BYTES = {
  2: 1, // UINT8
  4: 2, // INT16
  8: 4, // INT32
  16: 4, // FLOAT32
  64: 8, // FLOAT64
  256: 1, // INT8
  512: 2, // UINT16
  768: 4, // UINT32
};

async function readCompanionVolume(file, reference, roleLabel) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  if (header.version !== 1) {
    throw new Error(`${roleLabel} must be a NIfTI-1 file.`);
  }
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
  const bytesPerVoxel = NIFTI_DATATYPE_BYTES[header.datatype];
  if (!bytesPerVoxel) {
    throw new Error(`Unsupported NIfTI datatype ${header.datatype} in ${roleLabel}.`);
  }
  const voxOffset = header.voxOffset;
  if (
    !Number.isFinite(voxOffset) ||
    !Number.isInteger(voxOffset) ||
    voxOffset < 352 ||
    voxOffset + nx * ny * nz * bytesPerVoxel > bytes.byteLength
  ) {
    throw new Error(`${roleLabel} has an invalid single-file vox_offset (< 352) or truncated payload.`);
  }
  if ((header.xyztUnits & 7) > 3 || header.affineSource === "fallback") {
    throw new Error(`${roleLabel} requires a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`);
  }
  if (header.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(header.affine)) < 1e-12) {
    throw new Error(`Invalid spatial transform in ${roleLabel}.`);
  }
  const dims = [nx, ny, nz];
  const { data } = readNiftiFrames(bytes);
  if (data.length !== nx * ny * nz) {
    throw new Error(`${roleLabel} payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}).`);
  }
  if (!data.every(Number.isFinite)) {
    throw new Error(`${roleLabel} contains non-finite values.`);
  }
  const vol = { ...header, dims, data, fileName: file?.name || "", assumedUnitsMm: (header.xyztUnits & 7) === 0 };
  if (reference) requireGrid(reference, vol);
  return vol;
}

function readHeaderTrSec(ser) {
  const rawTr = ser.pixDims?.[4];
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = (ser.xyztUnits ?? 0) & 0x38;
  if (timeCode === 8) return rawTr; // seconds
  if (timeCode === 16) return rawTr / 1000; // milliseconds
  if (timeCode === 24) return rawTr / 1e6; // microseconds
  if (timeCode === 0 && rawTr <= 30) return rawTr; // uncoded plausible seconds
  return null;
}

function numVal(v, digits = null) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return digits === null ? v : Number(v.toFixed(digits));
}

function summarizeRegion(arr, regionMask) {
  const vals = [];
  for (let i = 0; i < arr.length; i += 1) {
    if (!regionMask[i]) continue;
    const v = arr[i];
    if (Number.isFinite(v)) vals.push(v);
  }
  if (!vals.length) {
    return { count: 0, median: Number.NaN, iqr: Number.NaN };
  }
  const sorted = Float64Array.from(vals).sort();
  const n = sorted.length;
  const q = (p) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  };
  return {
    count: n,
    median: q(0.5),
    iqr: q(0.75) - q(0.25),
  };
}

export async function analyze(inputs, params) {
  const ser = await series(inputs.image[0]);
  if (ser.version === 1 && (!Number.isInteger(ser.voxOffset) || ser.voxOffset < 352)) {
    throw new Error("Primary 4D NIfTI-1 series has an invalid single-file vox_offset (< 352).");
  }
  const nFrames = ser.frames;
  if (nFrames < 12) {
    throw new Error(`DSC-MRI series must have at least 12 dynamic frames, got ${nFrames}.`);
  }

  let maskVol = null;
  let roiIds = [];
  if (inputs.mask?.length) {
    maskVol = await readCompanionVolume(inputs.mask[0], ser, "ROI label mask");
    roiIds = checkLabels(maskVol.data);
    if (!roiIds.length) {
      throw new Error("The supplied ROI mask contains no nonzero labels.");
    }
  }

  let aifMaskVol = null;
  if (inputs.aifMask?.length) {
    aifMaskVol = await readCompanionVolume(inputs.aifMask[0], ser, "AIF mask");
    const aifIds = checkLabels(aifMaskVol.data);
    if (!aifIds.length) {
      throw new Error("The supplied AIF mask contains no nonzero voxels.");
    }
  }

  const headerTrSec = readHeaderTrSec(ser);
  const trSec = Number(params.trSec ?? headerTrSec ?? 2.0);
  const teMs = Number(params.teMs ?? 45);
  const deconvolutionMethod = params.deconvolutionMethod ?? "oSVD";
  const leakageCorrection = params.leakageCorrection ?? "bsw";
  const baselineMode = params.baselineMode ?? "auto";

  const [nx, ny, nz] = ser.dims;
  const nVox = nx * ny * nz;

  // Always derive whole-brain foreground, bolus timing, air noise floor, auto-AIF, and WBNE
  // reference from the full 4D volume; optional ROI label masks only slice summary table rows
  // so uploading a lesion ROI never distorts AIF or rCBV_norm calibration.
  const result = analyzeDscVolume(ser.data, [nx, ny, nz, nFrames], {
    deconvolutionMethod,
    leakageCorrection,
    teMs,
    trSec,
    oiThreshold: params.oiThreshold ?? 0.065,
    svdThreshold: params.svdThreshold ?? (deconvolutionMethod === "sSVD" ? 0.2 : 0.15),
    baselineMode,
    baselineStart: params.baselineStart ?? 1,
    baselineEnd: params.baselineEnd ?? 10,
    maskThresholdPct: params.maskThresholdPct ?? 20,
    aifVoxelCount: params.aifVoxelCount ?? 8,
    mask: null,
    aifMask: aifMaskVol ? aifMaskVol.data : null,
  });

  if (result.summary.validVoxelCount === 0) {
    throw new Error("No valid perfused voxels remained after deconvolution. Check TR, TE, mask, and AIF.");
  }

  const voxelMl = voxelSize(ser) / 1000;
  const hasBsw = leakageCorrection === "bsw" && result.maps.k2 !== null;

  const makeRegionRow = (regionName, regionMask, brainCount) => {
    const validSub = new Uint8Array(nVox);
    let validCount = 0;
    for (let i = 0; i < nVox; i += 1) {
      if (regionMask[i] && result.maps.validMask[i]) {
        validSub[i] = 1;
        validCount += 1;
      }
    }
    const rcbv = summarizeRegion(result.maps.rcbv, validSub);
    const rcbvUncorr = summarizeRegion(result.maps.rcbvUncorr, validSub);
    const rcbvNorm = summarizeRegion(result.maps.rcbvNorm, validSub);
    const rcbf = summarizeRegion(result.maps.rcbf, validSub);
    const mtt = summarizeRegion(result.maps.mtt, validSub);
    const tmax = summarizeRegion(result.maps.tmax, validSub);
    const ttp = summarizeRegion(result.maps.ttp, validSub);
    const k2 = hasBsw ? summarizeRegion(result.maps.k2, validSub) : null;
    const thr = summarizeRegion(result.maps.svdThreshold, validSub);

    const row = [
      regionName,
      brainCount,
      validCount,
      numVal(validCount * voxelMl, 3),
      numVal(rcbvNorm.median, 3),
      numVal(rcbvNorm.iqr, 3),
      numVal(rcbv.median, 2),
      numVal(rcbvUncorr.median, 2),
      numVal(rcbf.median, 1),
      numVal(mtt.median, 2),
      numVal(mtt.iqr, 2),
      numVal(tmax.median, 1),
      numVal(ttp.median, 1),
      numVal(thr.median, 2),
    ];
    if (hasBsw) {
      row.push(numVal(k2.median, 4), numVal(k2.iqr, 4));
    }
    return row;
  };

  const columns = [
    "region",
    "masked_voxels",
    "valid_voxels",
    "valid_volume_ml",
    "rcbv_norm_median",
    "rcbv_norm_iqr",
    "rcbv_median_ml_100g_rel",
    "rcbv_uncorr_median_ml_100g_rel",
    "rcbf_median_ml_100g_min_rel",
    "mtt_median_s",
    "mtt_iqr_s",
    "tmax_median_s",
    "ttp_median_s",
    "svd_cutoff_median",
  ];
  if (hasBsw) {
    columns.push("k2_median_s_inv", "k2_iqr_s_inv");
  }

  const rows = [
    makeRegionRow("Whole slab mask", result.maps.brainMask, result.summary.brainVoxelCount),
  ];
  if (maskVol) {
    const allRoiMask = new Uint8Array(nVox);
    let allRoiCount = 0;
    for (let i = 0; i < nVox; i += 1) {
      if (maskVol.data[i] !== 0 && result.maps.brainMask[i]) {
        allRoiMask[i] = 1;
        allRoiCount += 1;
      }
    }
    if (allRoiCount > 0) {
      rows.push(makeRegionRow("All masked ROIs", allRoiMask, allRoiCount));
    }
    for (const id of roiIds) {
      const sub = new Uint8Array(nVox);
      let count = 0;
      for (let i = 0; i < nVox; i += 1) {
        if (maskVol.data[i] === id && result.maps.brainMask[i]) {
          sub[i] = 1;
          count += 1;
        }
      }
      if (count > 0) rows.push(makeRegionRow(`ROI ${id}`, sub, count));
    }
  }

  const timeLabels = Array.from(result.curves.timeSec, (t) => `${Math.round(t)}s`);
  const plots = [
    {
      title: `Arterial Input Function ΔR2*(t) (${result.summary.aifVoxelCount} vox, peak ${result.summary.aifPeak.toFixed(1)} s⁻¹ at ${result.summary.aifTtpSec.toFixed(0)} s)`,
      kind: "line",
      labels: timeLabels,
      values: Array.from(result.curves.aif, (v) => Number(v.toFixed(4))),
    },
    {
      title: `WBNE Reference Tissue ΔR2*(t) (${result.summary.wbneVoxelCount} vox, ${(result.summary.wbneFraction * 100).toFixed(1)}% of mask)`,
      kind: "line",
      labels: timeLabels,
      values: Array.from(result.curves.wbne, (v) => Number(v.toFixed(4))),
    },
  ];

  const methodTitle =
    deconvolutionMethod === "oSVD"
      ? `oSVD (OI < ${params.oiThreshold ?? 0.065})`
      : `${deconvolutionMethod} (cutoff ${params.svdThreshold ?? (deconvolutionMethod === "sSVD" ? 0.2 : 0.15)})`;
  const leakageTitle = hasBsw ? "Boxerman 2006 BSW" : "No leakage correction";

  const metricsTable = {
    ...table(`DSC-MRI Brain Perfusion — ${methodTitle}, ${leakageTitle}`, columns, rows),
    plots,
  };

  const curveRows = Array.from(result.curves.timeSec, (t, idx) => [
    Number(t.toFixed(3)),
    Number(result.curves.aif[idx].toFixed(6)),
    Number(result.curves.wbne[idx].toFixed(6)),
    Number(result.curves.wholeBrainDr2[idx].toFixed(6)),
    Number(result.curves.wbneIntegral[idx].toFixed(6)),
  ]);
  const curvesTable = table(
    "AIF and whole-brain non-enhancing (WBNE) reference ΔR2*(t) curves",
    ["time_s", "aif_dr2_s_inv", "wbne_dr2_s_inv", "whole_brain_dr2_s_inv", "wbne_integral"],
    curveRows,
  );

  const images = {
    rcbv: imageResult("Relative CBV (mL/100 g nominal)", ser, result.maps.rcbv),
    rcbv_norm: imageResult("Slab-Normalized rCBV (ratio to WBNE median)", ser, result.maps.rcbvNorm),
    rcbf: imageResult("Relative CBF (mL/100 g/min nominal)", ser, result.maps.rcbf),
    mtt: imageResult("Mean Transit Time MTT (s)", ser, result.maps.mtt),
    tmax: imageResult("Residue Time-to-Maximum Tmax (s)", ser, result.maps.tmax),
    ttp: imageResult("Bolus Time-to-Peak TTP (s)", ser, result.maps.ttp),
    ...(hasBsw ? { k2: imageResult("BBB Leakage Coefficient K2 (s^-1)", ser, result.maps.k2) } : {}),
    svd_threshold: imageResult("Selected SVD Cutoff Fraction", ser, result.maps.svdThreshold),
    aif_mask: imageResult("Selected AIF Voxels", ser, result.maps.aifMask, true),
    valid_mask: imageResult("Valid Perfused Voxels", ser, result.maps.validMask, true),
  };

  const warnings = [...volumeWarnings([ser, maskVol, aifMaskVol])];
  if (headerTrSec !== null && Math.abs(trSec - headerTrSec) / headerTrSec > 0.05) {
    warnings.push(
      `Entered TR (${trSec.toFixed(3)} s) differs from NIfTI header pixdim[4] (${headerTrSec.toFixed(3)} s).`,
    );
  }
  if (result.summary.rejectedBaselineFrames.length > 0) {
    warnings.push(
      `Excluded pre-bolus motion outlier frame(s) [${result.summary.rejectedBaselineFrames.join(", ")}] from S0.`,
    );
  }
  if (result.summary.baselineOutlierFallbackUsed) {
    warnings.push("Short pre-bolus baseline retained motion-affected frame(s); verify S0 or use manual baseline.");
  }
  if (result.summary.aifFallbackUsed) {
    warnings.push("Automatic AIF used relaxed candidate criteria; verify aif_mask overlay.");
  }
  if (result.summary.aifMaskOutsideBrainCount > 0) {
    warnings.push(
      `Uploaded AIF mask includes ${result.summary.aifMaskOutsideBrainCount} voxel(s) outside the baseline brain mask.`,
    );
  }
  if (result.summary.aifMaskBelowNoiseFloorCount > 0) {
    warnings.push(
      `Uploaded AIF mask includes ${result.summary.aifMaskBelowNoiseFloorCount} voxel(s) hitting the signal noise floor.`,
    );
  }
  if (result.summary.aifPeakBelowFloor) {
    warnings.push(
      `AIF peak (${result.summary.aifPeak.toFixed(1)} s^-1) is below the expected arterial signal-drop threshold; verify AIF selection and TE.`,
    );
  }
  if (result.summary.bswSkipped) {
    warnings.push(`BSW leakage correction skipped: ${result.summary.bswSkipReason}`);
  }
  if (result.summary.clippedVoxelCount > 0) {
    warnings.push(`${result.summary.clippedVoxelCount} brain voxels hit the S/S0 >= 0.001 signal floor.`);
  }
  if (result.summary.outOfWindowDelayCount > 0) {
    warnings.push(
      `${result.summary.outOfWindowDelayCount} voxels excluded from valid_mask for out-of-window residue peak delay.`,
    );
  }

  const s = result.summary;
  const noteParts = [
    `${methodTitle} · ${leakageTitle}`,
    `${s.validVoxelCount}/${s.brainVoxelCount} valid voxels`,
    `median rCBV_norm = ${s.rcbvNorm.median.toFixed(2)} (ref ${s.wbneMedianRcbv.toFixed(1)} nominal)`,
    `MTT = ${s.mtt.median.toFixed(2)} s`,
    `Tmax = ${s.tmax.median.toFixed(1)} s`,
  ];
  if (hasBsw && s.rawT1Overshoot.count > 0) {
    noteParts.push(
      `raw T1-overshoot (${s.rawT1Overshoot.count} vox): signed rCBV ${s.rawT1Overshoot.medianUncorrSignedRcbv.toFixed(1)} → ${s.rawT1Overshoot.medianCorrSignedRcbv.toFixed(1)}`,
    );
  }
  if (warnings.length) {
    noteParts.push(warnings.join(" "));
  }

  const effectiveProvenanceParams = {
    deconvolutionMethod,
    leakageCorrection,
    teMs,
    trSec,
    ...(deconvolutionMethod === "oSVD"
      ? { oiThreshold: params.oiThreshold ?? 0.065 }
      : { svdThreshold: params.svdThreshold ?? (deconvolutionMethod === "sSVD" ? 0.2 : 0.15) }),
    baselineMode,
    ...(baselineMode === "manual"
      ? { baselineStart: s.baselineStart, baselineEnd: s.baselineEnd }
      : {}),
    maskThresholdPct: params.maskThresholdPct ?? 20,
    ...(!aifMaskVol ? { aifVoxelCount: params.aifVoxelCount ?? 8 } : {}),
  };

  return {
    tables: { metrics: metricsTable, curves: curvesTable },
    images,
    details: {
      deconvolutionMethod,
      leakageCorrection,
      parameters: effectiveProvenanceParams,
      nFrames,
      headerTrSec,
      trSource: params.trSec !== undefined ? "parameter" : headerTrSec !== null ? "header" : "default",
      teSource: params.teMs !== undefined ? "parameter" : "default",
      maskSource: "baseline_s0_threshold",
      roiMaskLoaded: Boolean(maskVol),
      aifSource: aifMaskVol ? "mask" : "auto",
      summary: s,
      warnings,
    },
    note: noteParts.join(" · "),
  };
}
