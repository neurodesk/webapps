import { analyzePetKinetics } from "@neurodesk/pet-kinetics";
import { series, volume, checkLabels, voxelSize, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { records, number, table } from "@neurodesk/analysis-workspace/tables";

function formatPlotTime(min) {
  return min < 10 ? min.toFixed(1) + "m" : Math.round(min) + "m";
}

// Resample a non-uniform PET TAC onto a uniform elapsed-time grid for display only,
// so the evenly spaced SVG chart renderer preserves true elapsed time on the x-axis.
function resampleTacLinear(midMin, values, count = 49) {
  const T = midMin.length;
  const tEnd = midMin[T - 1];
  const labels = [];
  const out = [];
  for (let k = 0; k < count; k++) {
    const t = (tEnd * k) / (count - 1);
    labels.push(formatPlotTime(t));
    if (t <= midMin[0]) {
      out.push(midMin[0] > 0 ? (values[0] * t) / midMin[0] : values[0]);
      continue;
    }
    let idx = 1;
    while (idx < T - 1 && midMin[idx] < t) idx++;
    const t0 = midMin[idx - 1];
    const t1 = midMin[idx];
    const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    out.push(values[idx - 1] + alpha * (values[idx] - values[idx - 1]));
  }
  return { labels, values: out };
}

function selectPeakTarget(roiResults, regions, model) {
  let best = null;
  let bestScore = -Infinity;
  for (const r of roiResults) {
    if (r.isReference) continue;
    const score = model === "PatlakRef" ? r.kiRef : r.bpNd;
    if (Number.isFinite(score) && score > bestScore) {
      bestScore = score;
      best = r.label;
    }
  }
  if (best != null) return regions.find((reg) => reg.id === best);
  return regions.find((reg) => !roiResults.find((r) => r.label === reg.id)?.isReference) ?? null;
}

export async function analyze({ pet, labels, timing }, params) {
  const grid = await series(pet[0]);
  const atlas = await volume(labels[0], grid, { allowSingleSlice: true });
  checkLabels(atlas.data);
  const rawTiming = await records(timing[0], ["start_s", "duration_s"]);
  const timingRows = rawTiming.map((row) => ({
    start_s: number(row.start_s, "frame start_s"),
    duration_s: number(row.duration_s, "frame duration_s"),
  }));

  const result = analyzePetKinetics({
    petData: grid.data,
    labels: atlas.data,
    timingRows,
    voxelVolumeMm3: voxelSize(grid),
    model: params.model,
    reference: params.reference,
    weighting: params.weighting,
    halfLifeMin: params.halfLifeMin,
    tStarMin: params.tStarMin,
    k2primeMode: params.k2primeMode,
    k2prime: params.k2prime,
    theta3Min: params.theta3Min,
    theta3Max: params.theta3Max,
    minR2: params.minR2,
  });

  const metricRows = result.roiResults.map((r) => [
    r.label,
    r.voxels,
    r.mm3,
    r.bpNd,
    r.r1,
    r.k2,
    r.k2prime,
    r.dvr,
    r.kiRef,
    r.v0,
    r.r2,
    r.isReference
      ? "reference"
      : r.valid
      ? r.boundaryHit
        ? "ok (boundary)"
        : "ok"
      : (r.reason ?? "excluded"),
  ]);

  const refCurve = resampleTacLinear(result.timing.midMin, result.refRegion.tac);
  const peakTarget = selectPeakTarget(result.roiResults, result.regions, result.model);
  const primaryTitle = result.model === "PatlakRef" ? "Regional Ki_ref (1/min)" : "Regional BP_ND";
  const primaryValues = result.roiResults.map((r) => (result.model === "PatlakRef" ? r.kiRef : r.bpNd));

  const metricPlots = [
    {
      title: primaryTitle,
      labels: result.roiResults.map((r) => String(r.label)),
      values: primaryValues,
    },
    {
      title: `Reference TAC (label ${result.reference})`,
      kind: "line",
      labels: refCurve.labels,
      values: refCurve.values,
    },
  ];
  if (peakTarget) {
    const peakCurve = resampleTacLinear(result.timing.midMin, peakTarget.tac);
    metricPlots.push({
      title: `Peak target TAC (label ${peakTarget.id})`,
      kind: "line",
      labels: peakCurve.labels,
      values: peakCurve.values,
    });
  }

  const metricsTable = {
    ...table(
      `Regional kinetics (${result.model})`,
      ["label", "voxels", "mm3", "bp_nd", "r1", "k2", "k2prime", "dvr", "ki_ref", "v0", "r2", "status"],
      metricRows
    ),
    plots: metricPlots,
  };

  const isGraphical = result.model === "LoganRef" || result.model === "PatlakRef";
  const tacsTable = isGraphical
    ? table(
        `Graphical plot data (${result.model})`,
        ["label", "frame", "mid_min", "x", "y", "y_fit"],
        result.tacRows.map((row) => [row.label, row.frame, row.midMin, row.x, row.y, row.yFit])
      )
    : table(
        `Regional time-activity curves (${result.model})`,
        ["label", "frame", "mid_min", "measured", "fitted"],
        result.tacRows.map((row) => [row.label, row.frame, row.midMin, row.measured, row.fitted])
      );

  const images = {};
  if (result.maps.bp_nd) images.bp_nd = imageResult("BP_ND", grid, result.maps.bp_nd);
  if (result.maps.r1) images.r1 = imageResult("R1 (relative delivery)", grid, result.maps.r1);
  if (result.maps.dvr) images.dvr = imageResult("DVR", grid, result.maps.dvr);
  if (result.maps.ki_ref) images.ki_ref = imageResult("Ki_ref (1/min)", grid, result.maps.ki_ref);
  if (result.maps.v0) images.v0 = imageResult("Patlak intercept V0", grid, result.maps.v0);
  images.fit_r2 = imageResult("Fit R²", grid, result.maps.fit_r2);
  images.valid = imageResult("Valid voxels", grid, result.maps.valid, true);

  const summaryParts = [
    `${result.model} · ref label ${result.reference}`,
    `${result.voxelSummary.validVoxels}/${result.voxelSummary.inMaskVoxels} valid voxels`,
  ];
  if (result.voxelSummary.boundaryHitVoxels > 0) {
    summaryParts.push(`${result.voxelSummary.boundaryHitVoxels} at basis bound`);
  }
  if (result.resolvedK2prime != null) {
    summaryParts.push(`k2' = ${result.resolvedK2prime.toFixed(4)} /min (${result.k2primeMode})`);
  }
  if (result.model === "PatlakRef") {
    summaryParts.push("Assumes irreversible trapping.");
  }
  if (result.warnings?.length) {
    summaryParts.push(result.warnings.join(" "));
  }

  const warnings = volumeWarnings([grid, atlas]);
  if (warnings.length) summaryParts.push(warnings.join(" "));
  const allWarnings = [...warnings, ...(result.warnings ?? [])];

  return {
    tables: {
      metrics: metricsTable,
      tacs: tacsTable,
    },
    images,
    details: {
      model: result.model,
      reference: result.reference,
      weighting: result.weighting,
      halfLifeMin: result.halfLifeMin,
      tStarMin: result.tStarMin,
      includedGraphicalFrames: result.includedGraphicalFrames,
      k2primeMode: result.k2primeMode,
      resolvedK2prime: result.resolvedK2prime,
      k2primeCalibration: result.k2primeCalibration,
      frames: result.timing.frames,
      totalDurationMin: result.timing.totalDurationMin,
      voxelSummary: result.voxelSummary,
      ...(allWarnings.length ? { warnings: allWarnings } : {}),
    },
    note: summaryParts.join(" · "),
  };
}
