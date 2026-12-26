import { runMyelinWaterAnalysis } from "@neurodesk/myelin-water";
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

async function readCompanionVolume(file, reference) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  if (header.version !== 1) {
    throw new Error("Companion B1+ and ROI mask maps must be NIfTI-1 files.");
  }
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 7) {
    throw new Error(`Unsupported NIfTI dimensionality dim[0]=${ndim}; expected a 2D or 3D NIfTI-1 map.`);
  }
  if (ndim >= 4 && header.dims.slice(4, ndim + 1).some((d) => !Number.isInteger(d) || d !== 1)) {
    throw new Error("Companion B1+ or mask map must be a single 3D volume (trailing dimensions must equal 1).");
  }
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = ndim === 2 ? 1 : header.dims[3];
  if (!Number.isInteger(nx) || nx < 1 || !Number.isInteger(ny) || ny < 1 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Unsupported companion image dimensions: ${nx}x${ny}x${nz}.`);
  }
  const bytesPerVoxel = NIFTI_DATATYPE_BYTES[header.datatype];
  if (!bytesPerVoxel) {
    throw new Error(`Unsupported NIfTI datatype ${header.datatype} in companion map.`);
  }
  const voxOffset = header.voxOffset;
  if (
    !Number.isFinite(voxOffset) ||
    !Number.isInteger(voxOffset) ||
    voxOffset < 348 ||
    voxOffset + nx * ny * nz * bytesPerVoxel > bytes.byteLength
  ) {
    throw new Error("Companion NIfTI file has an invalid vox_offset or truncated voxel payload.");
  }
  if ((header.xyztUnits & 7) > 3 || header.affineSource === "fallback") {
    throw new Error(`${file?.name ? `${file.name}: ` : ""}Physical measurements need a coded NIfTI affine (sform or qform) and valid spatial units (mm, m, or µm).`);
  }
  if (header.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(header.affine)) < 1e-12) {
    throw new Error("Invalid spatial transform.");
  }
  const dims = [nx, ny, nz];
  const { data } = readNiftiFrames(bytes);
  if (data.length !== nx * ny * nz) {
    throw new Error(`Companion NIfTI payload length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}).`);
  }
  if (!data.every(Number.isFinite)) {
    throw new Error("Companion map contains non-finite values.");
  }
  const vol = { ...header, dims, data, fileName: file?.name || "", assumedUnitsMm: (header.xyztUnits & 7) === 0 };
  if (reference) requireGrid(reference, vol);
  return vol;
}

function numVal(v, digits = null) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  return digits === null ? v : Number(v.toFixed(digits));
}

function summarizeSlice(arr, maskArr, validPredicate = null) {
  const vals = [];
  for (let i = 0; i < arr.length; i += 1) {
    if (!maskArr[i]) continue;
    const v = arr[i];
    if (!Number.isFinite(v)) continue;
    if (validPredicate && !validPredicate(i, v)) continue;
    vals.push(v);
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
  const nTE = ser.frames;
  if (nTE < 4) {
    throw new Error(`Multi-echo series must have at least 4 echoes, got ${nTE}.`);
  }

  const model = params.model ?? "epg";
  const flipAngleMode = params.flipAngleMode ?? "optimize";

  let b1Vol = null;
  if (model === "epg" && flipAngleMode === "b1map") {
    if (!inputs.b1map?.length) {
      throw new Error("EPG B1+ map mode requires a 3D transmit B1+ map on the same voxel grid.");
    }
    b1Vol = await readCompanionVolume(inputs.b1map[0], ser);
  }

  let maskVol = null;
  let roiIds = [];
  if (inputs.mask?.length) {
    maskVol = await readCompanionVolume(inputs.mask[0], ser);
    roiIds = checkLabels(maskVol.data);
    if (!roiIds.length) {
      throw new Error("The supplied ROI mask contains no nonzero labels.");
    }
  }

  const [nx, ny, nz] = ser.dims;
  const nVoxels = nx * ny * nz;
  const volumes = new Array(nTE);
  for (let t = 0; t < nTE; t += 1) {
    volumes[t] = ser.data.subarray(t * nVoxels, (t + 1) * nVoxels);
  }

  const effectiveParams = { ...params };
  if (maskVol) {
    // Explicit ROI mask overrides first-echo auto-thresholding; never fail on a blank hidden threshold.
    effectiveParams.maskThresholdPct = 0;
  }

  const result = runMyelinWaterAnalysis({
    volumes,
    nVoxels,
    mask: maskVol ? maskVol.data : null,
    b1Map: b1Vol ? b1Vol.data : null,
    params: effectiveParams,
  });

  if (result.counts.validVoxels === 0) {
    throw new Error("No valid voxels produced a positive T2 spectrum. Check echo spacing, mask, and B1+ units.");
  }

  const voxelMl = voxelSize(ser) / 1000;
  const isEpg = model === "epg";

  const makeRegionRow = (regionName, regionMask, eligibleCount) => {
    const validSub = new Uint8Array(nVoxels);
    const mwSub = new Uint8Array(nVoxels);
    const ieSub = new Uint8Array(nVoxels);
    const snrSub = new Uint8Array(nVoxels);
    const fnrSub = new Uint8Array(nVoxels);
    let validCount = 0;
    for (let i = 0; i < nVoxels; i += 1) {
      if (!regionMask[i]) continue;
      if (result.masks.valid[i]) {
        validSub[i] = 1;
        validCount += 1;
        if (result.masks.mwPool[i]) mwSub[i] = 1;
        if (result.masks.iePool[i]) ieSub[i] = 1;
        if (result.masks.finiteSnr[i]) snrSub[i] = 1;
        if (result.masks.finiteFnr[i]) fnrSub[i] = 1;
      }
    }
    const mwf = summarizeSlice(result.maps.mwf_pct, validSub);
    const ieFrac = summarizeSlice(result.maps.ie_fraction_pct, validSub);
    const mwT2 = summarizeSlice(result.maps.mw_gmt2_ms, mwSub);
    const ieT2 = summarizeSlice(result.maps.ie_gmt2_ms, ieSub);
    const alpha = isEpg ? summarizeSlice(result.maps.alpha_deg, validSub) : null;
    const snr = summarizeSlice(result.maps.snr, snrSub);
    const fnr = summarizeSlice(result.maps.fnr, fnrSub);
    const chi2 = summarizeSlice(result.maps.chi2_ratio, validSub);

    return [
      regionName,
      eligibleCount,
      validCount,
      Number((validCount * voxelMl).toFixed(4)),
      numVal(mwf.median, 3),
      numVal(mwf.iqr, 3),
      numVal(ieFrac.median, 3),
      mwT2.count,
      numVal(mwT2.median, 3),
      ieT2.count,
      numVal(ieT2.median, 3),
      ...(isEpg ? [numVal(alpha.median, 2)] : []),
      numVal(snr.median, 2),
      numVal(fnr.median, 2),
      numVal(chi2.median, 4),
    ];
  };

  const wholeMask = new Uint8Array(nVoxels).fill(1);
  const rows = [makeRegionRow(maskVol ? "whole_mask" : "foreground", wholeMask, result.counts.eligibleVoxels)];
  if (maskVol && roiIds.length > 1) {
    for (const id of roiIds) {
      const sub = new Uint8Array(nVoxels);
      let elig = 0;
      for (let i = 0; i < nVoxels; i += 1) {
        if (maskVol.data[i] === id) {
          sub[i] = 1;
          if (volumes[0][i] > 0) elig += 1;
        }
      }
      rows.push(makeRegionRow(`roi_${id}`, sub, elig));
    }
  }

  const columns = [
    "region",
    "eligible_voxels",
    "valid_voxels",
    "volume_ml",
    "mwf_median_pct",
    "mwf_iqr_pct",
    "ie_fraction_median_pct",
    "mw_gmt2_valid_voxels",
    "mw_gmt2_median_ms",
    "ie_gmt2_valid_voxels",
    "ie_gmt2_median_ms",
    ...(isEpg ? ["alpha_median_deg"] : []),
    "snr_median",
    "fnr_median",
    "chi2_median",
  ];

  const plots = [
    {
      title: "Mean normalized T2 spectrum (ms)",
      labels: Array.from(result.t2GridMs, (t2) => (t2 < 100 ? t2.toFixed(1) : Math.round(t2).toString())),
      values: Array.from(result.meanSpectrum, (v) => Number((v * 100).toFixed(4))),
    },
  ];
  if (result.sampleDecay) {
    let mse = 0;
    const obs = result.sampleDecay.observed;
    const fit = result.sampleDecay.fitted;
    for (let i = 0; i < obs.length; i += 1) {
      const d = obs[i] - fit[i];
      mse += d * d;
    }
    const rmsePct = obs[0] > 0 ? (Math.sqrt(mse / obs.length) / obs[0]) * 100 : 0;
    plots.push({
      title: `Representative echo decay (MWF ${result.sampleDecay.mwfPct.toFixed(1)}%, fit RMSE ${rmsePct.toFixed(2)}%)`,
      kind: "line",
      labels: Array.from(result.sampleDecay.echoTimesMs, (te) => `${Math.round(te)}ms`),
      values: Array.from(obs, (v) => Number(v.toFixed(4))),
    });
  }

  const modelTitle = isEpg
    ? `EPG (${flipAngleMode === "optimize" ? "optimized α" : flipAngleMode === "fixed" ? `fixed ${result.params.fixedFlipAngleDeg}°` : "B1+ map"}, ${result.params.regularization})`
    : `Multi-exponential (${result.params.regularization}, no EPG)`;

  const metricsTable = {
    ...table(`Myelin Water Imaging — ${modelTitle}`, columns, rows),
    plots,
  };

  const spectrumRows = Array.from(result.t2GridMs, (t2, j) => [
    Number(t2.toFixed(4)),
    Number(result.meanSpectrum[j].toFixed(6)),
    t2 >= result.params.spMinMs && t2 <= result.params.spMaxMs ? 1 : 0,
    t2 >= result.params.mpMinMs && t2 <= result.params.mpMaxMs ? 1 : 0,
  ]);
  const spectrumTable = table(
    "Mean normalized T2 distribution across valid voxels",
    ["t2_ms", "mean_normalized_amplitude", "in_myelin_window", "in_ie_window"],
    spectrumRows,
  );

  const images = {
    mwf_pct: imageResult("Myelin Water Fraction (%)", ser, result.maps.mwf_pct),
    ie_fraction_pct: imageResult("Intra/Extracellular Water Fraction (%)", ser, result.maps.ie_fraction_pct),
    mw_gmt2_ms: imageResult("Myelin Water gmT2 (ms)", ser, result.maps.mw_gmt2_ms),
    ie_gmt2_ms: imageResult("IE Water gmT2 (ms)", ser, result.maps.ie_gmt2_ms),
    ...(isEpg ? { alpha_deg: imageResult("Refocusing Flip Angle α (°)", ser, result.maps.alpha_deg) } : {}),
    snr: imageResult("Residual SNR", ser, result.maps.snr),
    fnr: imageResult("Fit-to-Noise Ratio (FNR)", ser, result.maps.fnr),
    chi2_ratio: imageResult("Regularization χ² Ratio", ser, result.maps.chi2_ratio),
    valid_mask: imageResult("Valid MWI Voxels", ser, result.maps.valid_mask, true),
  };

  const warnings = [...volumeWarnings([ser, maskVol, b1Vol])];
  if (result.counts.outOfRangeB1Count > 0) {
    warnings.push(`${result.counts.outOfRangeB1Count} voxels excluded for out-of-range B1+ values.`);
  }
  if (result.counts.unbracketedChi2Count > 0) {
    warnings.push(`${result.counts.unbracketedChi2Count} voxels had unbracketed χ² targets.`);
  }
  if (result.counts.exactFitCount > 0) {
    warnings.push(`${result.counts.exactFitCount} exact-fit voxels have infinite SNR (retained as valid).`);
  }
  if (isEpg && flipAngleMode === "optimize" && result.counts.atMinRefAngleCount > 0) {
    warnings.push(
      `${result.counts.atMinRefAngleCount} voxels reached the ${result.params.minRefAngleDeg}° flip-angle floor.`
    );
  }

  const s = result.summary;
  const noteParts = [
    modelTitle,
    `${result.counts.validVoxels}/${result.counts.eligibleVoxels} valid voxels`,
    `median MWF = ${Number.isFinite(s.mwf_pct.median) ? s.mwf_pct.median.toFixed(2) + "%" : "n/a"}`,
    `IE-gmT2 = ${Number.isFinite(s.ie_gmt2_ms.median) ? s.ie_gmt2_ms.median.toFixed(1) + " ms" : "n/a"}`,
  ];
  if (isEpg && Number.isFinite(s.alpha_deg?.median)) {
    noteParts.push(`α = ${s.alpha_deg.median.toFixed(1)}°`);
  }
  if (warnings.length) {
    noteParts.push(warnings.join(" "));
  }

  const effectiveProvenanceParams = {
    model,
    echoSpacingMs: result.params.echoSpacingMs,
    regularization: result.params.regularization,
    ...(result.params.regularization === "chi2" ? { chi2Factor: result.params.chi2Factor } : {}),
    ...(isEpg
      ? {
          flipAngleMode,
          t1Ms: result.params.t1Ms,
          refConAngleDeg: result.params.refConAngleDeg,
          ...(flipAngleMode === "optimize" ? { minRefAngleDeg: result.params.minRefAngleDeg } : {}),
          ...(flipAngleMode === "fixed" ? { fixedFlipAngleDeg: result.params.fixedFlipAngleDeg } : {}),
          ...(flipAngleMode === "b1map" ? { b1Units: result.params.b1Units } : {}),
        }
      : {}),
    t2MinMs: result.params.t2MinMs,
    t2MaxMs: result.params.t2MaxMs,
    nT2: result.params.nT2,
    spMinMs: result.params.spMinMs,
    spMaxMs: result.params.spMaxMs,
    mpMinMs: result.params.mpMinMs,
    mpMaxMs: result.params.mpMaxMs,
    sigmoidWidthMs: result.params.sigmoidWidthMs,
    ...(!maskVol ? { maskThresholdPct: result.params.maskThresholdPct } : {}),
  };

  return {
    tables: { metrics: metricsTable, spectrum: spectrumTable },
    images,
    details: {
      model,
      flipAngleMode: isEpg ? flipAngleMode : null,
      regularization: result.params.regularization,
      parameters: effectiveProvenanceParams,
      nEchoes: nTE,
      echoSpacingMs: result.params.echoSpacingMs,
      maskSource: maskVol ? "mask" : "first_echo_threshold",
      signalThreshold: result.signalThreshold,
      counts: result.counts,
      summary: result.summary,
      warnings,
    },
    note: noteParts.join(" · "),
  };
}
