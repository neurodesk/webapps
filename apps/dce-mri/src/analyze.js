import { analyzeDceMri } from "@neurodesk/dce-mri";
import { series, volume, checkLabels, voxelSize, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { records, number, table } from "@neurodesk/analysis-workspace/tables";

function formatPlotSec(sec) {
  return sec < 10 ? sec.toFixed(1) + "s" : Math.round(sec) + "s";
}

function resampleLinear(timesS, values, count = 49) {
  const T = timesS.length;
  const tEnd = timesS[T - 1];
  const labels = [];
  const out = [];
  for (let k = 0; k < count; k++) {
    const t = (tEnd * k) / (count - 1);
    labels.push(formatPlotSec(t));
    if (t <= timesS[0]) {
      out.push(values[0]);
      continue;
    }
    let idx = 1;
    while (idx < T - 1 && timesS[idx] < t) idx++;
    const t0 = timesS[idx - 1];
    const t1 = timesS[idx];
    const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    out.push(values[idx - 1] + alpha * (values[idx] - values[idx - 1]));
  }
  return { labels, values: out };
}

export async function analyze(inputs, params) {
  const grid = await series(inputs.dce[0]);
  const rawTiming = await records(inputs.timing[0], ["time_s"]);
  const timingRows = rawTiming.map((row) => ({
    time_s: number(row.time_s, "time_s"),
    ...(row.cp_mM != null && String(row.cp_mM).trim() !== ""
      ? { cp_mM: number(row.cp_mM, "cp_mM") }
      : row.aif_mM != null && String(row.aif_mM).trim() !== ""
      ? { aif_mM: number(row.aif_mM, "aif_mM") }
      : {}),
  }));

  let maskVol = null;
  let maskData = null;
  if (inputs.mask?.length) {
    maskVol = await volume(inputs.mask[0], grid, { allowSingleSlice: true });
    checkLabels(maskVol.data);
    maskData = maskVol.data;
  }

  let t10Vol = null;
  let t10Data = null;
  if (params.signalMode === "spgr" && inputs["t10-map"]?.length) {
    t10Vol = await volume(inputs["t10-map"][0], grid, { allowSingleSlice: true });
    t10Data = t10Vol.data;
  }

  const warnings = volumeWarnings([grid, maskVol, t10Vol]);

  const result = analyzeDceMri({
    dceData: grid.data,
    timingRows,
    expectedFrames: grid.frames,
    labels: maskData,
    t10Data,
    voxelVolumeMm3: voxelSize(grid),
    model: params.model,
    signalMode: params.signalMode,
    aifSource: params.aifSource,
    bolusArrivalS: params.bolusArrivalS,
    skipFrames: params.skipFrames,
    baselineFrames: params.baselineFrames,
    baselineFloor: params.baselineFloor,
    trMs: params.trMs,
    flipAngleDeg: params.flipAngleDeg,
    t10Ms: params.t10Ms,
    relaxivity: params.relaxivity,
    hct: params.hct,
    doseScale: params.doseScale,
    kepMin: params.kepMin,
    kepMax: params.kepMax,
    patlakStartS: params.patlakStartS,
    patlakEndS: params.patlakEndS,
    iaucWindowS: params.iaucWindowS,
    minR2: params.minR2,
  });

  const metricRows = result.roiResults.map((r) => [
    r.label,
    r.voxels,
    r.validVoxels,
    r.mm3,
    r.ktransMean,
    r.ktransSd,
    r.veMean,
    r.vpMean,
    r.kepMean,
    r.iaucMean,
    r.iaucSd,
    r.peakMean,
    r.ttpMeanS,
    r.r2Mean,
  ]);

  const plots = [];
  if (result.roiCurves.length) {
    const c0 = resampleLinear(result.timing.relTimeS, result.roiCurves[0].curve);
    const yUnit = result.signalMode === "relative" ? "ΔS/S0" : "mM";
    plots.push({
      title: `Mean tissue curve (label ${result.roiCurves[0].label}, ${yUnit})`,
      kind: "line",
      labels: c0.labels,
      values: c0.values,
    });
  }
  if (result.aif) {
    const aifPlot = resampleLinear(result.timing.relTimeS, result.aif.cpAtFrames);
    plots.push({
      title: `Plasma AIF (${result.aif.source}, mM)`,
      kind: "line",
      labels: aifPlot.labels,
      values: aifPlot.values,
    });
  }
  if (result.roiResults.length > 1) {
    plots.push({
      title: result.model === "iAUC" ? "Regional mean iAUC" : "Regional mean Ktrans (1/min)",
      labels: result.roiResults.map((r) => String(r.label)),
      values: result.roiResults.map((r) => (result.model === "iAUC" ? r.iaucMean : r.ktransMean)),
    });
  }

  const metricsTable = {
    ...table(
      `Regional DCE kinetics (${result.model})`,
      [
        "label",
        "voxels",
        "valid_voxels",
        "mm3",
        "ktrans_mean",
        "ktrans_sd",
        "ve_mean",
        "vp_mean",
        "kep_mean",
        "iauc_mean",
        "iauc_sd",
        "peak_mean",
        "ttp_mean_s",
        "r2_mean",
      ],
      metricRows
    ),
    plots,
  };

  const curvesTable = table(
    `Time-concentration curves (${result.model})`,
    ["label", "frame", "time_s", "aif_cp", "measured", "fitted"],
    result.curveRows.map((row) => [row.label, row.frame, row.timeS, row.aif, row.measured, row.fitted])
  );

  const images = {};
  if (result.maps.ktrans) images.ktrans = imageResult("Ktrans (1/min)", grid, result.maps.ktrans);
  if (result.maps.ve) images.ve = imageResult("ve (EES fraction)", grid, result.maps.ve);
  if (result.maps.vp) images.vp = imageResult("vp (plasma fraction)", grid, result.maps.vp);
  if (result.maps.kep) images.kep = imageResult("kep (1/min)", grid, result.maps.kep);
  if (result.maps.iauc) {
    images.iauc = imageResult(
      result.signalMode === "relative" ? "Relative iAUC (min)" : "iAUC (mM·min)",
      grid,
      result.maps.iauc
    );
  }
  if (result.maps.peak_conc) {
    images.peak_conc = imageResult(
      result.signalMode === "relative" ? "Peak relative enhancement" : "Peak concentration (mM)",
      grid,
      result.maps.peak_conc
    );
  }
  if (result.maps.ttp_s) images.ttp_s = imageResult("Time to peak (s)", grid, result.maps.ttp_s);
  if (result.maps.fit_r2) images.fit_r2 = imageResult("Fit R²", grid, result.maps.fit_r2);
  images.valid = imageResult("Valid voxels", grid, result.maps.valid, true);

  const summaryParts = [
    `${result.model} (${result.signalMode})`,
    `${result.voxelSummary.validVoxels}/${result.voxelSummary.inMaskVoxels} valid voxels`,
    `t0 = ${params.bolusArrivalS} s`,
  ];
  if (result.signalMode === "spgr") {
    summaryParts.push(
      `TR = ${params.trMs} ms, FA = ${params.flipAngleDeg}°, ${result.usedT10Map ? "T10 map" : `T10 = ${params.t10Ms} ms`}, r1 = ${params.relaxivity}`
    );
  } else if (result.signalMode === "relative") {
    summaryParts.push("Semi-quantitative ΔS/S0 (not calibrated mM)");
  }
  if (result.voxelSummary.exclusionCounts.saturated > 0) {
    summaryParts.push(`${result.voxelSummary.exclusionCounts.saturated} saturated`);
  }
  if (result.warnings?.length) {
    summaryParts.push(result.warnings.join(" "));
  }

  if (warnings.length) summaryParts.push(warnings.join(" "));
  const allWarnings = [...warnings, ...(result.warnings ?? [])];

  return {
    tables: {
      metrics: metricsTable,
      curves: curvesTable,
    },
    images,
    details: {
      model: result.model,
      signalMode: result.signalMode,
      aifSource: result.aifSource,
      usedMask: result.usedMask,
      usedT10Map: result.usedT10Map,
      frames: result.timing.frames,
      totalDurationS: result.timing.totalDurationS,
      voxelSummary: result.voxelSummary,
      roiCurveFits: result.roiResults.map((r) => ({ label: r.label, ...r.roiCurveFit })),
      ...(allWarnings.length ? { warnings: allWarnings } : {}),
    },
    note: summaryParts.join(" · "),
  };
}
