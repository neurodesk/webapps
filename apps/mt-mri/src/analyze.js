import { analyzeMtVolumes } from "@neurodesk/mt-mri";
import { volume, checkLabels, voxelSize, imageResult, volumeWarnings } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

function numVal(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : v;
}

export async function analyze(inputs, params) {
  const mode = params.mode ?? "mtsat";
  const mtwVol = await volume(inputs.mtw[0], null, { allowSingleSlice: true });
  const pdwVol = await volume(inputs.pdw[0], mtwVol, { allowSingleSlice: true });

  let t1wVol = null;
  if (mode === "mtsat") {
    if (!inputs.t1w?.length) {
      throw new Error("MTsat mode requires a T1-weighted FLASH volume (T1w).");
    }
    t1wVol = await volume(inputs.t1w[0], mtwVol, { allowSingleSlice: true });
  }

  let b1Vol = null;
  if (mode === "mtsat" && inputs.b1map?.length) {
    b1Vol = await volume(inputs.b1map[0], mtwVol, { allowSingleSlice: true });
  }

  let maskVol = null;
  if (inputs.mask?.length) {
    maskVol = await volume(inputs.mask[0], mtwVol, { allowSingleSlice: true });
    checkLabels(maskVol.data);
  }

  const result = analyzeMtVolumes({
    mtw: mtwVol.data,
    pdw: pdwVol.data,
    t1w: t1wVol ? t1wVol.data : null,
    b1map: b1Vol ? b1Vol.data : null,
    mask: maskVol ? maskVol.data : null,
    params,
  });

  const voxelMl = voxelSize(mtwVol) / 1000;
  const inactiveParameters =
    mode === "mtr"
      ? [
          "mtFlipDeg",
          "mtTrMs",
          "pdFlipDeg",
          "pdTrMs",
          "t1FlipDeg",
          "t1TrMs",
          "angleApprox",
          "b1Units",
          "b1CorrectionModel",
          "b1Factor",
        ]
      : b1Vol
        ? []
        : ["b1Units", "b1CorrectionModel", "b1Factor"];
  const activeParameters = Object.fromEntries(
    Object.entries(params).filter(([k]) => !inactiveParameters.includes(k))
  );

  const plots = result.plot ? [result.plot] : [];

  if (mode === "mtr") {
    const mkRow = (r) => [
      r.region,
      r.maskedVoxels,
      r.mtr.count,
      Number((r.mtr.count * voxelMl).toFixed(4)),
      numVal(r.mtr.median),
      numVal(r.mtr.iqr),
      numVal(r.mtr.mean),
      numVal(r.mtr.sd),
    ];
    const rows = [mkRow(result.overall), ...result.regions.map(mkRow)];
    const metricsTable = {
      ...table(
        "Magnetization Transfer Ratio (MTR)",
        [
          "region",
          "masked_voxels",
          "valid_mtr_voxels",
          "volume_ml",
          "mtr_median_pct",
          "mtr_iqr_pct",
          "mtr_mean_pct",
          "mtr_sd_pct",
        ],
        rows
      ),
      plots,
    };

    const images = {
      mtr: imageResult("MTR (%)", mtwVol, result.maps.mtr),
      valid_mask: imageResult("Valid MTR voxels", mtwVol, result.validMasks.mtr, true),
    };

    const noteParts = [
      "MTR (2-volume)",
      `${result.overall.mtr.count}/${result.overall.maskedVoxels} valid voxels`,
      `median MTR = ${result.overall.mtr.median !== null ? result.overall.mtr.median.toFixed(1) + "%" : "n/a"}`,
    ];
    const allWarnings = [...volumeWarnings([mtwVol, pdwVol, t1wVol, b1Vol, maskVol]), ...result.warnings];
    if (allWarnings.length) noteParts.push(allWarnings.join(" "));

    return {
      tables: { metrics: metricsTable },
      images,
      details: {
        mode: "mtr",
        parameters: activeParameters,
        inactiveParameters,
        maskSource: result.maskSource,
        foregroundThreshold: result.foregroundThreshold,
        exclusions: result.exclusions,
        warnings: allWarnings,
        overall: result.overall,
        regions: result.regions,
      },
      note: noteParts.join(" · "),
    };
  }

  // MTsat mode
  const mkRow = (r) => [
    r.region,
    r.maskedVoxels,
    r.mtsat.count,
    r.t1.count,
    Number((r.mtsat.count * voxelMl).toFixed(4)),
    numVal(r.mtsat.median),
    numVal(r.mtsat.iqr),
    numVal(r.t1.median),
    numVal(r.t1.iqr),
    numVal(r.r1.median),
    numVal(r.r1.iqr),
    ...(result.exportMtr ? [numVal(r.mtr?.median), numVal(r.mtr?.iqr)] : []),
  ];
  const columns = [
    "region",
    "masked_voxels",
    "valid_mtsat_voxels",
    "valid_t1_voxels",
    "volume_ml",
    "mtsat_median_pu",
    "mtsat_iqr_pu",
    "t1_median_s",
    "t1_iqr_s",
    "r1_median_s1",
    "r1_iqr_s1",
    ...(result.exportMtr ? ["mtr_median_pct", "mtr_iqr_pct"] : []),
  ];
  const rows = [mkRow(result.overall), ...result.regions.map(mkRow)];
  const approxLabel = result.parameters.angleApprox === "tangent" ? "Edwards 2·tan(b·α/2)" : "Helms small-angle";
  const b1Label = result.b1Corrected
    ? `, ${result.parameters.b1CorrectionModel === "lipp" ? "Lipp" : "Helms"} B1+ C=${result.parameters.b1Factor}`
    : "";

  const metricsTable = {
    ...table(`Magnetization Transfer Saturation (${approxLabel}${b1Label})`, columns, rows),
    plots,
  };

  const images = {
    mtsat: imageResult("MTsat (p.u.)", mtwVol, result.maps.mtsat),
    t1_s: imageResult("T1 relaxation time (s)", mtwVol, result.maps.t1),
    r1_s1: imageResult("R1 relaxation rate (s⁻¹)", mtwVol, result.maps.r1),
    ...(result.exportMtr ? { mtr: imageResult("MTR (%)", mtwVol, result.maps.mtr) } : {}),
    valid_mask: imageResult("Valid MTsat voxels", mtwVol, result.validMasks.mtsat, true),
  };

  const w = result.overall;
  const noteParts = [
    `MTsat (${approxLabel}${b1Label})`,
    `${w.mtsat.count}/${w.maskedVoxels} valid voxels`,
    `median MTsat = ${w.mtsat.median !== null ? w.mtsat.median.toFixed(2) + " p.u." : "n/a"}`,
    `T1 = ${w.t1.median !== null ? w.t1.median.toFixed(3) + " s" : "n/a"}`,
    `R1 = ${w.r1.median !== null ? w.r1.median.toFixed(3) + " s⁻¹" : "n/a"}`,
  ];
  if (result.exportMtr && w.mtr?.median !== null) {
    noteParts.push(`MTR = ${w.mtr.median.toFixed(1)}%`);
  }
  const allWarnings = [...volumeWarnings([mtwVol, pdwVol, t1wVol, b1Vol, maskVol]), ...result.warnings];
  if (allWarnings.length) noteParts.push(allWarnings.join(" "));

  return {
    tables: { metrics: metricsTable },
    images,
    details: {
      mode: "mtsat",
      b1Corrected: result.b1Corrected,
      exportMtr: result.exportMtr,
      parameters: activeParameters,
      inactiveParameters,
      maskSource: result.maskSource,
      foregroundThreshold: result.foregroundThreshold,
      exclusions: result.exclusions,
      warnings: allWarnings,
      overall: result.overall,
      regions: result.regions,
    },
    note: noteParts.join(" · "),
  };
}
