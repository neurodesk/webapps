import { analyzeMicroCtBone, checkGridAlignment } from "@neurodesk/microct-bone";
import { volume, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

// Preserve full IEEE-754 precision in exported CSV cells (report.js formats display values).
function numVal(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? "" : v;
}

export async function analyze(inputs, params) {
  const primary = await volume(inputs.image[0]);

  let voiMask = null;
  if (inputs.mask?.length) {
    // Load independently and apply strict 8-corner physical tolerance (< 0.5 * minSpacing)
    const maskVol = await volume(inputs.mask[0]);
    checkGridAlignment(primary, maskVol, "VOI mask");
    checkLabels(maskVol.data);
    voiMask = maskVol.data;
  }

  const result = analyzeMicroCtBone({
    data: primary.data,
    dims: primary.dims,
    affine: primary.affine,
    voiMask,
    analysisMode: params.analysisMode,
    thresholdMode: params.thresholdMode,
    thresholdValue: params.thresholdValue,
    removeFloatingIslands: params.removeFloatingIslands,
    sliceAxis: params.sliceAxis,
  });

  const inactiveParameters = [];
  if (params.thresholdMode !== "manual") inactiveParameters.push("thresholdValue");
  if (params.analysisMode !== "cortical") inactiveParameters.push("sliceAxis");

  const sp = result.spacing;
  const seg = result.segmentation;

  if (result.analysisMode === "cortical") {
    const s = result.summary;
    const rows = [
      ["TV", numVal(s.tvMm3), "mm³", "Total VOI volume"],
      ["BV", numVal(s.bvMm3), "mm³", "Segmented bone volume inside VOI"],
      ["BV/TV", numVal(s.bvTvPct), "%", "Bone volume fraction"],
      ["Ct.Ar (mean)", numVal(s.ctArMeanMm2), "mm²", "Mean cross-sectional cortical bone area"],
      ["Tt.Ar (mean)", numVal(s.ttArMeanMm2), "mm²", "Mean total periosteal area (intact rings)"],
      ["Ma.Ar (mean)", numVal(s.maArMeanMm2), "mm²", "Mean medullary cavity area (intact rings)"],
      ["Ct.Ar/Tt.Ar (mean)", numVal(s.ctArOverTtArMeanPct), "%", "Mean cortical area fraction (intact rings)"],
      ["Closed Ct.Po (mean)", numVal(s.closedCtPoMeanPct), "%", "Mean closed 2D intracortical porosity (intact rings)"],
      ["Ct.Th (mean)", numVal(s.ctThMm.mean), "mm", "3D local cortical thickness (closed-pore-filled)"],
      ["Ct.Th (SD)", numVal(s.ctThMm.sd), "mm", "3D local cortical thickness SD"],
      ["Ct.Th (median)", numVal(s.ctThMm.median), "mm", "3D local cortical thickness median"],
      ["Imax (mean)", numVal(s.imaxMeanMm4), "mm⁴", "Mean maximum principal area moment of inertia"],
      ["Imin (mean)", numVal(s.iminMeanMm4), "mm⁴", "Mean minimum principal area moment of inertia"],
      ["J (mean)", numVal(s.jMeanMm4), "mm⁴", "Mean polar moment of inertia (Imax + Imin)"],
      ["Intact ring slices", s.intactRingSlices, "slices", `Out of ${s.totalBoneSlices} bone slices along ${s.sliceAxis.toUpperCase()}`],
      ["Open/cropped ring slices", s.openRingSlices, "slices", "Excluded from Tt.Ar, Ma.Ar, and closed Ct.Po"],
      ["Voxel spacing", `${(sp.dx * 1000).toFixed(2)}×${(sp.dy * 1000).toFixed(2)}×${(sp.dz * 1000).toFixed(2)}`, "µm", "Physical voxel dimensions from NIfTI affine"],
    ];

    const plots = [];
    if (result.histograms.ctTh) {
      plots.push({
        title: "Cortical thickness Ct.Th distribution (% of cortical voxels)",
        labels: result.histograms.ctTh.labels,
        values: result.histograms.ctTh.pct,
      });
    }
    const ctArLabels = result.sliceRecords.map((r) => String(r.slice));
    const ctArValues = result.sliceRecords.map((r) => r.ctArMm2);
    plots.push({
      title: `Cross-sectional Ct.Ar (mm²) along ${s.sliceAxis.toUpperCase()}`,
      kind: "line",
      labels: ctArLabels,
      values: ctArValues,
    });

    const metricsTable = {
      ...table("Cortical bone morphometry (Bouxsein et al. 2010)", ["metric", "value", "unit", "description"], rows),
      plots,
    };

    const sliceRows = result.sliceRecords.map((r) => [
      r.slice,
      r.ringStatus,
      r.multiBone ? "yes" : "no",
      numVal(r.ctArMm2),
      numVal(r.ttArMm2),
      numVal(r.maArMm2),
      numVal(r.ctArOverTtArPct),
      numVal(r.closedCtPoPct),
      numVal(r.imaxMm4),
      numVal(r.iminMm4),
      numVal(r.jMm4),
    ]);

    const slicesTable = table(
      `Per-slice cortical geometry along ${s.sliceAxis.toUpperCase()}`,
      ["slice", "ring_status", "multi_bone", "ct_ar_mm2", "tt_ar_mm2", "ma_ar_mm2", "ct_ar_tt_ar_pct", "closed_ct_po_pct", "imax_mm4", "imin_mm4", "j_mm4"],
      sliceRows
    );

    const images = {
      ct_th_mm: imageResult("Cortical thickness Ct.Th (mm)", primary, result.maps.ctThMm),
      bone_mask: imageResult("Segmented bone mask", primary, result.maps.boneMask, true),
    };

    const noteParts = [
      `cortical (${s.sliceAxis.toUpperCase()}-axis, ${s.intactRingSlices}/${s.totalBoneSlices} intact rings)`,
      `Ct.Ar = ${s.ctArMeanMm2 !== null ? s.ctArMeanMm2.toPrecision(4) + " mm²" : "n/a"}`,
      `Ct.Th = ${s.ctThMm.mean !== null ? s.ctThMm.mean.toPrecision(4) + " mm" : "n/a"}`,
      `J = ${s.jMeanMm4 !== null ? s.jMeanMm4.toPrecision(4) + " mm⁴" : "n/a"}`,
      `seg=${seg.resolvedMethod} (${seg.appliedThreshold.toPrecision(4)})`,
    ];
    if (result.diagnostics.warnings.length) {
      noteParts.push(result.diagnostics.warnings.join(" "));
    }

    return {
      tables: { metrics: metricsTable, slices: slicesTable },
      images,
      details: {
        analysisMode: "cortical",
        inactiveParameters,
        dims: result.dims,
        spacing: result.spacing,
        segmentation: result.segmentation,
        summary: result.summary,
        diagnostics: result.diagnostics,
      },
      note: noteParts.join(" · "),
    };
  }

  // Trabecular 3D morphometry mode
  const s = result.summary;
  const c = s.connectivity;
  const rows = [
    ["TV", numVal(s.tvMm3), "mm³", "Total VOI volume"],
    ["BV", numVal(s.bvMm3), "mm³", "Segmented bone volume inside VOI"],
    ["BV/TV", numVal(s.bvTvPct), "%", "Bone volume fraction"],
    ["BS", numVal(s.bsMm2), "mm²", "Marching Cubes bone surface area"],
    ["BS/BV", numVal(s.bsBvMmInv), "mm⁻¹", "Specific bone surface"],
    ["BS/TV", numVal(s.bsTvMmInv), "mm⁻¹", "Bone surface density"],
    ["Tb.Th (mean)", numVal(s.tbThMm.mean), "mm", "Direct 3D local trabecular thickness mean"],
    ["Tb.Th (SD)", numVal(s.tbThMm.sd), "mm", "Direct 3D local trabecular thickness SD"],
    ["Tb.Th (median)", numVal(s.tbThMm.median), "mm", "Direct 3D local trabecular thickness median"],
    ["Tb.Th (IQR)", numVal(s.tbThMm.iqr), "mm", "Direct 3D local trabecular thickness IQR"],
    ["Tb.Sp (mean)", numVal(s.tbSpMm.mean), "mm", "Direct 3D local trabecular separation mean"],
    ["Tb.Sp (SD)", numVal(s.tbSpMm.sd), "mm", "Direct 3D local trabecular separation SD"],
    ["Tb.Sp (median)", numVal(s.tbSpMm.median), "mm", "Direct 3D local trabecular separation median"],
    ["Tb.Sp (IQR)", numVal(s.tbSpMm.iqr), "mm", "Direct 3D local trabecular separation IQR"],
    ["Tb.N (spacing-derived)", numVal(s.tbNSpacingMmInv), "mm⁻¹", "1 / (Tb.Th + Tb.Sp) spacing-derived estimate"],
    ["Tb.N* (plate model)", numVal(s.tbNPlateMmInv), "mm⁻¹", "(BV/TV) / Tb.Th"],
    ["Conn.D (BoneJ)", numVal(c.connDBoneJ), "mm⁻³", "(1 − χ_edge) / TV (Odgaard & Gundersen 1993; stack TV)"],
    ["Conn.D (−χ_edge/TV)", numVal(c.connDOdgaard), "mm⁻³", "−χ_edge / TV (stack TV; periodic cell volume is (n−1)³·v)"],
    ["Euler χ_raw", c.chiRaw, "—", "Raw 26-connected 3D Euler characteristic"],
    ["Euler χ_edge", numVal(c.chiEdgeCorrected), "—", "Odgaard–Gundersen edge-corrected Euler characteristic"],
    ["Betti β₀ (components)", c.beta0, "—", "26-connected bone components inside VOI"],
    ["Betti β₁ (raw loops)", c.beta1Raw, "—", "β₀ + β₂ − χ_raw"],
    ["Betti β₂ (cavities)", c.beta2, "—", "6-connected enclosed interior marrow cavities"],
    ["Voxel spacing", `${(sp.dx * 1000).toFixed(2)}×${(sp.dy * 1000).toFixed(2)}×${(sp.dz * 1000).toFixed(2)}`, "µm", "Physical voxel dimensions from NIfTI affine"],
    ["Segmentation", `${seg.resolvedMethod} (thr=${seg.appliedThreshold.toPrecision(4)})`, "—", `Purification removed ${seg.purification.removedComponents} islands (${seg.purification.removedVoxels} voxels)`],
  ];

  const plots = [];
  if (result.histograms.tbTh) {
    plots.push({
      title: "Trabecular thickness Tb.Th distribution (% of bone voxels)",
      labels: result.histograms.tbTh.labels,
      values: result.histograms.tbTh.pct,
    });
  }
  if (result.histograms.tbSp) {
    plots.push({
      title: "Trabecular separation Tb.Sp distribution (% of marrow voxels)",
      labels: result.histograms.tbSp.labels,
      values: result.histograms.tbSp.pct,
    });
  }

  const metricsTable = {
    ...table("Trabecular 3D bone morphometry (Bouxsein et al. 2010)", ["metric", "value", "unit", "description"], rows),
    plots,
  };

  const images = {
    tb_th_mm: imageResult("Trabecular thickness Tb.Th (mm)", primary, result.maps.tbThMm),
    tb_sp_mm: imageResult("Trabecular separation Tb.Sp (mm)", primary, result.maps.tbSpMm),
    bone_mask: imageResult("Segmented bone mask", primary, result.maps.boneMask, true),
  };

  const noteParts = [
    `BV/TV = ${s.bvTvPct.toFixed(2)}%`,
    `Tb.Th = ${s.tbThMm.mean !== null ? s.tbThMm.mean.toPrecision(4) + " mm" : "n/a"}`,
    `Tb.Sp = ${s.tbSpMm.mean !== null ? s.tbSpMm.mean.toPrecision(4) + " mm" : "n/a"}`,
    `BS/BV = ${s.bsBvMmInv !== null ? s.bsBvMmInv.toFixed(2) + " mm⁻¹" : "n/a"}`,
    `Conn.D = ${c.connDBoneJ !== null ? c.connDBoneJ.toFixed(2) + " mm⁻³" : "n/a"}`,
    `seg=${seg.resolvedMethod}`,
  ];
  if (result.diagnostics.warnings.length) {
    noteParts.push(result.diagnostics.warnings.join(" "));
  }

  return {
    tables: { metrics: metricsTable },
    images,
    details: {
      analysisMode: "trabecular",
      inactiveParameters,
      dims: result.dims,
      spacing: result.spacing,
      segmentation: result.segmentation,
      summary: result.summary,
      diagnostics: result.diagnostics,
    },
    note: noteParts.join(" · "),
  };
}
