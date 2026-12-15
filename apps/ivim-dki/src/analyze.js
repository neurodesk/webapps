import { analyzeIvimDki, checkGridAlignment, parseBvals, parseBvecs } from "@neurodesk/ivim-dki";
import { series, volume, checkLabels, voxelSize, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

// Preserve full IEEE-754 precision in exported CSV cells (report.js handles display formatting).
function numVal(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : v;
}

export async function analyze(inputs, params) {
  const mode = params.mode;
  const dwi = await series(inputs.image[0]);
  const bvalText = await inputs.bval[0].text();
  const bvals = parseBvals(bvalText, dwi.frames);

  let bvecs = null;
  if (mode === "dki") {
    if (!inputs.bvec?.length) {
      throw new Error(
        "DKI mode requires a gradient directions (.bvec) file alongside .bval. Switch to IVIM mode for trace-weighted low-b DWI."
      );
    }
    const bvecText = await inputs.bvec[0].text();
    bvecs = parseBvecs(bvecText, bvals, { maxBValue: params.maxBValue });
  }

  let labels = null;
  if (inputs.mask?.length) {
    // Load independently and apply strict 8-corner physical displacement tolerance (< 0.5 * minSpacing)
    const maskVol = await volume(inputs.mask[0]);
    checkGridAlignment(dwi, maskVol, "ROI mask");
    checkLabels(maskVol.data);
    labels = maskVol.data;
  }

  const result = analyzeIvimDki({
    mode,
    data: dwi.data,
    dims: dwi.dims,
    frames: dwi.frames,
    voxelVolumeMm3: voxelSize(dwi),
    bvals,
    bvecs,
    labels,
    dkiEstimator: params.dkiEstimator,
    ivimEstimator: params.ivimEstimator,
    bSplit: params.bSplit,
    maxBValue: params.maxBValue,
    maskThresholdPct: params.maskThresholdPct,
    minR2: params.minR2,
    maxPerfusionFraction: params.maxPerfusionFraction,
    maxDStar: params.maxDStar,
  });

  const inactiveParameters = [
    ...(mode === "dki"
      ? ["ivimEstimator", "bSplit", "maxPerfusionFraction", "maxDStar"]
      : ["dkiEstimator"]),
    ...(labels ? ["maskThresholdPct"] : []),
  ];
  const activeParameters = Object.fromEntries(
    Object.entries(params).filter(([k]) => !inactiveParameters.includes(k))
  );

  if (mode === "dki") {
    const w = result.wholeSummary;
    const mkRow = (name, r) => [
      name,
      r.eligibleVoxels,
      r.fittedVoxels,
      r.validVoxels,
      numVal(r.validVolumeMl),
      numVal(r.md.median),
      numVal(r.md.iqr),
      numVal(r.fa.median),
      numVal(r.fa.iqr),
      numVal(r.mk.median),
      numVal(r.mk.iqr),
      numVal(r.ak.median),
      numVal(r.rk.median),
      numVal(r.mkt.median),
      numVal(r.r2.median),
    ];
    const rows = [mkRow("whole_mask", w)];
    for (const r of result.roiSummaries) rows.push(mkRow(`roi_${r.label}`, r));

    const plots = [];
    if (result.histogram) {
      plots.push({
        title: "Mean kurtosis (MK) distribution (% of valid voxels)",
        labels: result.histogram.labels,
        values: result.histogram.pct,
      });
    }
    plots.push({
      title: "Median normalized shell signal decay (S / S0)",
      kind: "line",
      labels: result.curves.map((c) => `b=${c.bValue}`),
      values: result.curves.map((c) => numVal(c.observedNorm)),
    });

    const metricsTable = {
      ...table(
        `Diffusion kurtosis imaging (${result.estimator.toUpperCase()})`,
        [
          "region",
          "eligible_voxels",
          "fitted_voxels",
          "valid_voxels",
          "volume_ml",
          "md_median_1e-3",
          "md_iqr_1e-3",
          "fa_median",
          "fa_iqr",
          "mk_median",
          "mk_iqr",
          "ak_median",
          "rk_median",
          "mkt_median",
          "r2_median",
        ],
        rows
      ),
      plots,
    };

    const curvesTable = table(
      "Shell-averaged normalized DKI decay (observed vs isotropic median fit)",
      ["b_s_mm2", "volumes", "observed_s_s0", "predicted_s_s0"],
      result.curves.map((c) => [c.bValue, c.count, numVal(c.observedNorm), numVal(c.predictedNorm)])
    );

    const images = {
      mk: imageResult("Mean kurtosis MK", dwi, result.maps.mk),
      md: imageResult("Mean diffusivity MD (×10⁻³ mm²/s)", dwi, result.maps.md),
      fa: imageResult("Fractional anisotropy FA", dwi, result.maps.fa),
      ak: imageResult("Axial kurtosis AK", dwi, result.maps.ak),
      rk: imageResult("Radial kurtosis RK", dwi, result.maps.rk),
      mkt: imageResult("Mean kurtosis tensor MKT", dwi, result.maps.mkt),
      ad: imageResult("Axial diffusivity AD (×10⁻³ mm²/s)", dwi, result.maps.ad),
      rd: imageResult("Radial diffusivity RD (×10⁻³ mm²/s)", dwi, result.maps.rd),
      s0: imageResult("Baseline signal S0", dwi, result.maps.s0),
      r2: imageResult("Signal R²", dwi, result.maps.r2),
      valid_mask: imageResult("Valid voxels", dwi, result.maps.validMask, true),
    };

    const noteParts = [
      `DKI (${result.estimator.toUpperCase()})`,
      `${w.validVoxels}/${w.eligibleVoxels} valid voxels`,
      `median MD = ${w.md.median !== null ? w.md.median.toFixed(3) : "n/a"} ×10⁻³ mm²/s`,
      `FA = ${w.fa.median !== null ? w.fa.median.toFixed(3) : "n/a"}`,
      `MK = ${w.mk.median !== null ? w.mk.median.toFixed(3) : "n/a"}`,
      `MKT = ${w.mkt.median !== null ? w.mkt.median.toFixed(3) : "n/a"}`,
      `R² = ${w.r2.median !== null ? w.r2.median.toFixed(3) : "n/a"}`,
    ];
    if (result.diagnostics.warnings.length) noteParts.push(result.diagnostics.warnings.join(" "));

    return {
      tables: { metrics: metricsTable, curves: curvesTable },
      images,
      details: {
        mode: "dki",
        estimator: result.estimator,
        parameters: activeParameters,
        inactiveParameters,
        acquisition: result.acquisition,
        wholeSummary: result.wholeSummary,
        roiSummaries: result.roiSummaries,
        diagnostics: result.diagnostics,
      },
      note: noteParts.join(" · "),
    };
  }

  // IVIM mode
  const w = result.wholeSummary;
  const ivimRow = (name, r) => [
    name,
    r.eligibleVoxels,
    r.fittedVoxels,
    r.validVoxels,
    r.dStarIdentifiableVoxels,
    numVal(r.validVolumeMl),
    numVal(r.fPct.median),
    numVal(r.fPct.iqr),
    numVal(r.D.median),
    numVal(r.D.iqr),
    numVal(r.dStar.median),
    numVal(r.dStar.iqr),
    numVal(r.fDStar.median),
    numVal(r.r2.median),
  ];
  const rows = [ivimRow("whole_mask", w)];
  for (const r of result.roiSummaries) rows.push(ivimRow(`roi_${r.label}`, r));

  const plots = [];
  if (result.histogram) {
    plots.push({
      title: "Perfusion fraction f (%) distribution (% of valid voxels)",
      labels: result.histogram.labels,
      values: result.histogram.pct,
    });
  }
  plots.push({
    title: "Median normalized IVIM signal decay (S / S0)",
    kind: "line",
    labels: result.curves.map((c) => `b=${c.bValue}`),
    values: result.curves.map((c) => numVal(c.observedNorm)),
  });

  const metricsTable = {
    ...table(
      `IVIM bi-exponential perfusion (${result.estimator})`,
      [
        "region",
        "eligible_voxels",
        "fitted_voxels",
        "valid_voxels",
        "dstar_identifiable_voxels",
        "volume_ml",
        "f_median_pct",
        "f_iqr_pct",
        "d_median_1e-3",
        "d_iqr_1e-3",
        "dstar_median_1e-3",
        "dstar_iqr_1e-3",
        "fdstar_median_1e-3",
        "r2_median",
      ],
      rows
    ),
    plots,
  };

  const curvesTable = table(
    "Median normalized IVIM decay across b-values (observed vs median per-voxel model fit)",
    ["b_s_mm2", "repeats", "observed_s_s0", "predicted_s_s0"],
    result.curves.map((c) => [c.bValue, c.count, numVal(c.observedNorm), numVal(c.predictedNorm)])
  );

  const images = {
    ivim_f: imageResult("Perfusion fraction f (%)", dwi, result.maps.ivimF),
    ivim_d: imageResult("Tissue diffusivity D (×10⁻³ mm²/s)", dwi, result.maps.ivimD),
    ivim_dstar: imageResult("Pseudo-diffusion D* (×10⁻³ mm²/s)", dwi, result.maps.ivimDStar),
    ivim_fdstar: imageResult("Perfusion flow index f·D* (×10⁻³ mm²/s)", dwi, result.maps.ivimFDStar),
    s0: imageResult("Baseline signal S0", dwi, result.maps.s0),
    r2: imageResult("Signal R²", dwi, result.maps.r2),
    valid_mask: imageResult("Valid voxels", dwi, result.maps.validMask, true),
  };

  const noteParts = [
    `IVIM (${result.estimator})`,
    `${w.validVoxels}/${w.eligibleVoxels} valid voxels (${w.dStarIdentifiableVoxels} D*-identifiable)`,
    `median f = ${w.fPct.median !== null ? w.fPct.median.toFixed(1) + "%" : "n/a"}`,
    `D = ${w.D.median !== null ? w.D.median.toFixed(3) : "n/a"} ×10⁻³ mm²/s`,
    `D* = ${w.dStar.median !== null ? w.dStar.median.toFixed(1) : "n/a"} ×10⁻³ mm²/s`,
    `R² = ${w.r2.median !== null ? w.r2.median.toFixed(3) : "n/a"}`,
  ];
  if (result.diagnostics.warnings.length) noteParts.push(result.diagnostics.warnings.join(" "));

  return {
    tables: { metrics: metricsTable, curves: curvesTable },
    images,
    details: {
      mode: "ivim",
      estimator: result.estimator,
      parameters: activeParameters,
      inactiveParameters,
      acquisition: result.acquisition,
      wholeSummary: result.wholeSummary,
      roiSummaries: result.roiSummaries,
      diagnostics: result.diagnostics,
    },
    note: noteParts.join(" · "),
  };
}
