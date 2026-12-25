import { analyzeT1Mapping, checkGridAlignment } from "@neurodesk/t1-mapping";
import { series, volume, checkLabels, voxelSize, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

function numVal(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : v;
}

export async function analyze(inputs, params) {
  const mode = params.mode;
  const img = await series(inputs.image[0]);

  let b1Vol = null;
  let b1Data = null;
  if (mode === "vfa" && inputs.b1map?.length) {
    b1Vol = await volume(inputs.b1map[0], null, { allowSingleSlice: true });
    checkGridAlignment(img, b1Vol, "B1+ flip-angle map");
    b1Data = b1Vol.data;
  }

  let maskVol = null;
  let labels = null;
  if (inputs.mask?.length) {
    maskVol = await volume(inputs.mask[0], null, { allowSingleSlice: true });
    checkGridAlignment(img, maskVol, "ROI label mask");
    checkLabels(maskVol.data);
    labels = maskVol.data;
  }

  const inputWarns = volumeWarnings([img, b1Vol, maskVol]);

  const result = analyzeT1Mapping({
    mode,
    data: img.data,
    dims: img.dims,
    frames: img.frames,
    voxelVolumeMm3: voxelSize(img),
    b1Data,
    b1Units: params.b1Units,
    labels,
    vfaEstimator: params.vfaEstimator,
    trMs: params.trMs,
    flipAnglesDeg: params.flipAnglesDeg,
    inversionTimesMs: params.inversionTimesMs,
    irDataType: params.irDataType,
    t1MinMs: params.t1MinMs,
    t1MaxMs: params.t1MaxMs,
    t1StarMinMs: params.t1StarMinMs,
    t1StarMaxMs: params.t1StarMaxMs,
    maskThresholdPct: params.maskThresholdPct,
    minR2: params.minR2,
  });

  const inactiveParameters = [
    ...(mode === "vfa"
      ? ["inversionTimesMs", "irDataType", "t1StarMinMs", "t1StarMaxMs", ...(b1Data ? [] : ["b1Units"])]
      : mode === "ir"
        ? ["vfaEstimator", "trMs", "flipAnglesDeg", "b1Units", "t1StarMinMs", "t1StarMaxMs"]
        : ["vfaEstimator", "trMs", "flipAnglesDeg", "b1Units"]),
    ...(labels ? ["maskThresholdPct"] : []),
  ];
  const activeParameters = Object.fromEntries(
    Object.entries(params).filter(([k]) => !inactiveParameters.includes(k))
  );

  if (mode === "vfa") {
    const w = result.wholeSummary;
    const mkRow = (name, r) => [
      name,
      r.eligibleVoxels,
      r.fittedVoxels,
      r.validVoxels,
      numVal(r.validVolumeMl),
      numVal(r.t1Ms.median),
      numVal(r.t1Ms.iqr),
      numVal(r.r1S1.median),
      numVal(r.r1S1.iqr),
      numVal(r.m0.median),
      numVal(r.fitR2.median),
    ];
    const rows = [mkRow("whole_mask", w)];
    for (const r of result.roiSummaries) rows.push(mkRow(`roi_${r.label}`, r));

    const plots = [];
    if (result.histogram) {
      plots.push({
        title: "T1 distribution (ms, % of valid voxels)",
        labels: result.histogram.labels,
        values: result.histogram.pct,
      });
    }
    plots.push({
      title: "Median SPGR signal vs flip angle (°)",
      kind: "line",
      labels: result.curves.map((c) => `${c.xValue}°`),
      values: result.curves.map((c) => numVal(c.observed)),
    });

    const metricsTable = {
      ...table(
        `Variable Flip Angle T1 mapping (${result.estimator.toUpperCase()})`,
        [
          "region",
          "eligible_voxels",
          "fitted_voxels",
          "valid_voxels",
          "volume_ml",
          "t1_median_ms",
          "t1_iqr_ms",
          "r1_median_s1",
          "r1_iqr_s1",
          "m0_median",
          "fit_r2_median",
        ],
        rows
      ),
      plots,
    };

    const curvesTable = table(
      "Median SPGR signal across flip angles (observed vs median per-voxel model fit)",
      ["flip_angle_deg", "observed_signal", "predicted_signal"],
      result.curves.map((c) => [c.xValue, numVal(c.observed), numVal(c.predicted)])
    );

    const images = {
      t1_ms: imageResult("T1 relaxation time (ms)", img, result.maps.t1Ms),
      r1_s1: imageResult("R1 relaxation rate (s⁻¹)", img, result.maps.r1S1),
      m0: imageResult("Equilibrium signal M0", img, result.maps.m0),
      fit_r2: imageResult("Signal fit R²", img, result.maps.fitR2),
      valid_mask: imageResult("Valid voxels", img, result.maps.validMask, true),
    };

    const noteParts = [
      `VFA (${result.estimator.toUpperCase()}${result.acquisition.b1Corrected ? ", B1+-corrected" : ""})`,
      `${w.validVoxels}/${w.eligibleVoxels} valid voxels`,
      `median T1 = ${w.t1Ms.median !== null ? w.t1Ms.median.toFixed(1) + " ms" : "n/a"}`,
      `R1 = ${w.r1S1.median !== null ? w.r1S1.median.toFixed(3) + " s⁻¹" : "n/a"}`,
    ];
    const allWarnings = [...inputWarns, ...result.diagnostics.warnings];
    if (allWarnings.length) noteParts.push(allWarnings.join(" "));

    return {
      tables: { metrics: metricsTable, curves: curvesTable },
      images,
      details: {
        mode: "vfa",
        estimator: result.estimator,
        parameters: activeParameters,
        inactiveParameters,
        acquisition: result.acquisition,
        wholeSummary: result.wholeSummary,
        roiSummaries: result.roiSummaries,
        diagnostics: { ...result.diagnostics, warnings: allWarnings },
      },
      note: noteParts.join(" · "),
    };
  }

  // IR or MOLLI mode
  const isMolli = mode === "molli";
  const w = result.wholeSummary;
  const irRow = (name, r) => [
    name,
    r.eligibleVoxels,
    r.fittedVoxels,
    r.validVoxels,
    numVal(r.validVolumeMl),
    numVal(r.t1Ms.median),
    numVal(r.t1Ms.iqr),
    ...(isMolli ? [numVal(r.t1StarMs?.median), numVal(r.t1StarMs?.iqr)] : []),
    numVal(r.r1S1.median),
    numVal(r.r1S1.iqr),
    numVal(r.amplitude.median),
    numVal(r.invRatio.median),
    numVal(r.fitR2.median),
  ];
  const rows = [irRow("whole_mask", w)];
  for (const r of result.roiSummaries) rows.push(irRow(`roi_${r.label}`, r));

  const plots = [];
  if (result.histogram) {
    plots.push({
      title: "T1 distribution (ms, % of valid voxels)",
      labels: result.histogram.labels,
      values: result.histogram.pct,
    });
  }
  plots.push({
    title: `Median ${isMolli ? "MOLLI" : "IR"} signal vs inversion time TI (ms)`,
    kind: "line",
    labels: result.curves.map((c) => `${c.xValue}`),
    values: result.curves.map((c) => numVal(c.observed)),
  });

  const columns = [
    "region",
    "eligible_voxels",
    "fitted_voxels",
    "valid_voxels",
    "volume_ml",
    "t1_median_ms",
    "t1_iqr_ms",
    ...(isMolli ? ["t1star_median_ms", "t1star_iqr_ms"] : []),
    "r1_median_s1",
    "r1_iqr_s1",
    "amplitude_median",
    "inv_ratio_median",
    "fit_r2_median",
  ];

  const metricsTable = {
    ...table(
      isMolli ? "MOLLI Look-Locker T1 mapping (Barral RD-NLS)" : "Inversion Recovery T1 mapping (Barral RD-NLS)",
      columns,
      rows
    ),
    plots,
  };

  const curvesTable = table(
    `Median ${isMolli ? "MOLLI" : "IR"} recovery across TI (observed vs median per-voxel model fit)`,
    ["ti_ms", "observed_signal", "predicted_signal"],
    result.curves.map((c) => [c.xValue, numVal(c.observed), numVal(c.predicted)])
  );

  const images = {
    t1_ms: imageResult(isMolli ? "Look-Locker corrected T1 (ms)" : "T1 relaxation time (ms)", img, result.maps.t1Ms),
    ...(isMolli ? { t1star_ms: imageResult("Apparent T1* (ms)", img, result.maps.t1StarMs) } : {}),
    r1_s1: imageResult("R1 relaxation rate (s⁻¹)", img, result.maps.r1S1),
    amplitude: imageResult("Recovery amplitude a", img, result.maps.amplitude),
    inv_ratio: imageResult(isMolli ? "Inversion ratio B / A" : "Amplitude ratio -b / a", img, result.maps.invRatio),
    fit_r2: imageResult("Signal fit R²", img, result.maps.fitR2),
    valid_mask: imageResult("Valid voxels", img, result.maps.validMask, true),
  };

  const noteParts = [
    isMolli ? "MOLLI (RD-NLS)" : `IR (${params.irDataType}, RD-NLS)`,
    `${w.validVoxels}/${w.eligibleVoxels} valid voxels`,
    `median T1 = ${w.t1Ms.median !== null ? w.t1Ms.median.toFixed(1) + " ms" : "n/a"}`,
    ...(isMolli ? [`T1* = ${w.t1StarMs?.median !== null ? w.t1StarMs.median.toFixed(1) + " ms" : "n/a"}`] : []),
    `R1 = ${w.r1S1.median !== null ? w.r1S1.median.toFixed(3) + " s⁻¹" : "n/a"}`,
    `fit R² = ${w.fitR2.median !== null ? w.fitR2.median.toFixed(3) : "n/a"}`,
  ];
  const allWarnings = [...inputWarns, ...result.diagnostics.warnings];
  if (allWarnings.length) noteParts.push(allWarnings.join(" "));

  return {
    tables: { metrics: metricsTable, curves: curvesTable },
    images,
    details: {
      mode,
      estimator: result.estimator,
      parameters: activeParameters,
      inactiveParameters,
      acquisition: result.acquisition,
      wholeSummary: result.wholeSummary,
      roiSummaries: result.roiSummaries,
      diagnostics: { ...result.diagnostics, warnings: allWarnings },
    },
    note: noteParts.join(" · "),
  };
}
