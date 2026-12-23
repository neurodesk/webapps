import { analyzeDixonFat, checkGridAlignment } from "@neurodesk/dixon-fat";
import { series, volume, requireGrid, checkLabels, voxelSize, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

function fmtVal(v, digits = 2) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : Number(v.toFixed(digits));
}

export async function analyze(inputs, params) {
  const mode = params.mode;
  let primaryGrid;
  let secondaryData = null;
  let expectedFrames = 1;

  if (mode === "dixon-pair") {
    primaryGrid = await volume(inputs.image[0]);
    if (!inputs.fat?.length) {
      throw new Error("Dixon water / fat pair mode requires a 3D Fat NIfTI volume in the Fat slot.");
    }
    const fatVol = await volume(inputs.fat[0], primaryGrid);
    checkGridAlignment(primaryGrid, fatVol, "Fat volume", 0.5);
    secondaryData = fatVol.data;
    expectedFrames = 1;
  } else {
    primaryGrid = await series(inputs.image[0]);
    expectedFrames = primaryGrid.frames;
    if (mode === "multi-echo-complex") {
      if (!inputs.phase?.length) {
        throw new Error(
          "Multi-echo complex mode requires a 4D Phase NIfTI volume aligned with the 4D Magnitude volume. Switch to Multi-echo magnitude only if phase is unavailable."
        );
      }
      const phaseSeries = await series(inputs.phase[0]);
      requireGrid(primaryGrid, phaseSeries);
      checkGridAlignment(primaryGrid, phaseSeries, "Phase series", 0.5);
      if (phaseSeries.frames !== primaryGrid.frames) {
        throw new Error(
          `Phase frame count (${phaseSeries.frames}) does not match magnitude frame count (${primaryGrid.frames}).`
        );
      }
      secondaryData = phaseSeries.data;
    }
  }

  let maskData = null;
  if (inputs.mask?.length) {
    const maskVol = await volume(inputs.mask[0], primaryGrid);
    checkGridAlignment(primaryGrid, maskVol, "ROI mask", 0.5);
    checkLabels(maskVol.data);
    maskData = maskVol.data;
  }

  const result = analyzeDixonFat({
    mode,
    primaryData: primaryGrid.data,
    secondaryData,
    dims: primaryGrid.dims,
    expectedFrames,
    voxelVolumeMm3: voxelSize(primaryGrid),
    labels: maskData,
    echoTimesMs: params.echoTimesMs,
    imagingFrequencyMHz: params.imagingFrequencyMHz,
    fatSpectrum: params.fatSpectrum,
    phaseSign: params.phaseSign,
    phaseUnits: params.phaseUnits,
    complexEstimator: params.complexEstimator,
    fatDominance: params.fatDominance,
    maxOffResonanceHz: params.maxOffResonanceHz,
    maxR2Star: params.maxR2Star,
    spatialSmoothness: params.spatialSmoothness,
    maskThresholdPct: params.maskThresholdPct,
    minExplainedEnergy: params.minExplainedEnergy,
    minSnr: params.minSnr,
  });

  const ffTitle = mode === "dixon-pair" ? "Signal fat fraction (%)" : "Fat / signal fat fraction (%)";
  const w = result.wholeSummary;
  const rows = [
    [
      "whole_mask",
      w.maskedVoxels,
      w.validVoxels,
      fmtVal(w.validVolumeMl, 3),
      fmtVal(w.fatFraction.median, 2),
      fmtVal(w.fatFraction.iqr, 2),
      fmtVal(w.fatFraction.mean, 2),
      fmtVal(w.fatFraction.sd, 2),
      fmtVal(w.r2Star.median, 2),
      fmtVal(w.r2Star.iqr, 2),
      fmtVal(w.offResonanceHz.median, 2),
      fmtVal(w.explainedEnergy.median, 4),
    ],
  ];
  for (const r of result.roiSummaries) {
    rows.push([
      `label_${r.label}`,
      r.totalVoxels,
      r.validVoxels,
      fmtVal(r.volumeMl, 3),
      fmtVal(r.fatFraction.median, 2),
      fmtVal(r.fatFraction.iqr, 2),
      fmtVal(r.fatFraction.mean, 2),
      fmtVal(r.fatFraction.sd, 2),
      fmtVal(r.r2Star.median, 2),
      fmtVal(r.r2Star.iqr, 2),
      fmtVal(r.offResonanceHz.median, 2),
      fmtVal(r.explainedEnergy.median, 4),
    ]);
  }

  const plots = [
    {
      title: `${ffTitle} distribution (% of valid voxels)`,
      labels: result.histogram.labels,
      values: result.histogram.pct.map((p) => Number(p.toFixed(2))),
    },
  ];
  if (result.echoCurves?.waterDominant) {
    plots.push({
      title: `Median water-dominant echo signal (<30%, n=${result.echoCurves.waterDominant.count})`,
      kind: "line",
      labels: result.echoCurves.teMs.map((t) => `${t.toFixed(1)} ms`),
      values: result.echoCurves.waterDominant.observed.map((v) => Number(v.toFixed(4))),
    });
  }
  if (result.echoCurves?.fatDominant) {
    plots.push({
      title: `Median fat-dominant echo signal (>70%, n=${result.echoCurves.fatDominant.count})`,
      kind: "line",
      labels: result.echoCurves.teMs.map((t) => `${t.toFixed(1)} ms`),
      values: result.echoCurves.fatDominant.observed.map((v) => Number(v.toFixed(4))),
    });
  }

  const metricsTable = {
    ...table(
      `Regional fat quantification (${mode})`,
      [
        "region",
        "voxels",
        "valid_voxels",
        "volume_ml",
        "ff_median_pct",
        "ff_iqr_pct",
        "ff_mean_pct",
        "ff_sd_pct",
        "r2star_median_s-1",
        "r2star_iqr_s-1",
        "off_resonance_median_hz",
        "explained_energy_median",
      ],
      rows
    ),
    plots,
  };

  const tables = { metrics: metricsTable };
  if (result.echoCurves) {
    const curveRows = result.echoCurves.teMs.map((te, idx) => [
      idx + 1,
      Number(te.toFixed(3)),
      result.echoCurves.waterDominant ? fmtVal(result.echoCurves.waterDominant.observed[idx], 5) : "",
      result.echoCurves.waterDominant ? fmtVal(result.echoCurves.waterDominant.predicted[idx], 5) : "",
      result.echoCurves.fatDominant ? fmtVal(result.echoCurves.fatDominant.observed[idx], 5) : "",
      result.echoCurves.fatDominant ? fmtVal(result.echoCurves.fatDominant.predicted[idx], 5) : "",
    ]);
    tables.curves = table(
      "Median compartment echo curves (observed vs fitted)",
      ["echo", "te_ms", "water_dom_obs", "water_dom_fit", "fat_dom_obs", "fat_dom_fit"],
      curveRows
    );
  }

  const images = {
    fat_fraction: imageResult(ffTitle, primaryGrid, result.maps.fatFractionMap),
  };
  if (result.maps.waterMap) images.water = imageResult("Water signal", primaryGrid, result.maps.waterMap);
  if (result.maps.fatMap) images.fat = imageResult("Fat signal", primaryGrid, result.maps.fatMap);
  if (result.maps.r2StarMap) images.r2star = imageResult("R2* (1/s)", primaryGrid, result.maps.r2StarMap);
  if (result.maps.offResonanceMap) {
    images.off_resonance_hz = imageResult("Off-resonance (Hz)", primaryGrid, result.maps.offResonanceMap);
  }
  if (result.maps.explainedEnergyMap) {
    images.explained_energy = imageResult("Explained signal energy", primaryGrid, result.maps.explainedEnergyMap);
  }
  if (result.maps.totalSignalMap) {
    images.total_signal = imageResult("Total signal (W + F)", primaryGrid, result.maps.totalSignalMap);
  }
  images.valid_mask = imageResult("Valid voxels", primaryGrid, result.maps.validMask, true);

  const noteParts = [
    `${mode}`,
    `${w.validVoxels}/${w.maskedVoxels} valid voxels (${w.validFractionPct.toFixed(1)}%)`,
    `median FF = ${w.fatFraction.median !== null ? w.fatFraction.median.toFixed(1) + "%" : "n/a"}`,
  ];
  if (w.r2Star.median !== null) noteParts.push(`median R2* = ${w.r2Star.median.toFixed(1)} s⁻¹`);
  if (w.offResonanceHz.median !== null) noteParts.push(`median ψ = ${w.offResonanceHz.median.toFixed(1)} Hz`);
  if (result.phaseSign) noteParts.push(`phase sign ${result.phaseSign.detectedSign > 0 ? "+1" : "-1"}`);
  if (result.phaseScaling) noteParts.push(`phase ${result.phaseScaling.detectedUnits}`);
  if (result.diagnostics.medianBranchGap !== null && result.diagnostics.medianBranchGap !== undefined) {
    noteParts.push(
      `branch gap = ${result.diagnostics.medianBranchGap.toFixed(4)} (${(result.diagnostics.nearTieFraction * 100).toFixed(1)}% near-ties, ${(result.diagnostics.altBranchPreferredFraction * 100).toFixed(1)}% alt-branch preferred)`
    );
  }
  if (result.diagnostics.notes?.length) {
    noteParts.push(result.diagnostics.notes.join(" "));
  }
  if (result.diagnostics.warnings?.length) {
    noteParts.push(result.diagnostics.warnings.join(" "));
  }

  return {
    tables,
    images,
    details: {
      mode,
      timing: result.timing,
      phaseScaling: result.phaseScaling,
      phaseSign: result.phaseSign,
      tissueMask: result.tissueMask,
      wholeSummary: result.wholeSummary,
      roiSummaries: result.roiSummaries,
      diagnostics: {
        ...result.diagnostics,
        dephasing: undefined,
      },
    },
    note: noteParts.join(" · "),
  };
}
