// Structured HTML volumetry report renderer for `#report` (.nd-viewer-report).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";

export function renderVolumetryReport(container, run, inputName) {
  const { analysis } = run;
  const { metrics, leakGuard, parameters } = analysis;
  const isSinus = analysis.mode === "sinus";

  const lead = isSinus && metrics.sinus
    ? `Maxillary sinus volume ${formatOpt(metrics.sinus.volumeCm3, 2)} cm³ · Floor Z ${formatOpt(metrics.sinus.floorZMm, 1)} mm · Virtual graft (+${formatOpt(metrics.sinus.graftLiftMm, 1)} mm, planar lift): ${formatOpt(metrics.sinus.graftVolumeCm3, 2)} cm³ (${formatOpt(metrics.sinus.graftVolumeMm3, 0)} mm³)`
    : `Pharyngeal airway volume ${formatOpt(metrics.volumeCm3, 2)} cm³ · Axial MCA ${formatOpt(metrics.mca?.areaMm2, 2)} mm² at Z = ${formatOpt(metrics.mca?.zMm, 1)} mm · Height ${formatOpt(metrics.heightMm, 1)} mm`;

  const banners = analysis.warnings?.length
    ? analysis.warnings.map((text) => ({ text, kind: !leakGuard.passed ? "error" : "warning" }))
    : !leakGuard.passed
      ? [
          {
            text: "Warning: segmented cavity triggered a leak guard. Lower the CBCT grey-value threshold or tighten Z bounds before relying on measurements.",
            kind: "error",
          },
        ]
      : [];

  const summaryRows = isSinus && metrics.sinus
    ? [
        { cells: ["Total sinus volume", `${formatOpt(metrics.sinus.volumeCm3, 3)} cm³ (${formatOpt(metrics.sinus.volumeMm3, 1)} mm³)`] },
        { cells: ["Sinus floor Z-level (physical base)", `${formatOpt(metrics.sinus.floorZMm, 2)} mm`] },
        { cells: ["Sinus roof Z-level", `${formatOpt(metrics.sinus.roofZMm, 2)} mm`] },
        { cells: ["Superior–inferior extent", `${formatOpt(metrics.sinus.superiorExtentMm, 2)} mm`] },
        { cells: ["Anteroposterior extent", `${formatOpt(metrics.sinus.apExtentMm, 2)} mm`] },
        { cells: ["Mediolateral extent", `${formatOpt(metrics.sinus.mlExtentMm, 2)} mm`] },
        { cells: ["Virtual graft elevation height", `${formatOpt(metrics.sinus.graftLiftMm, 1)} mm`] },
        {
          cells: [
            "Virtual sinus-floor graft fill volume (planar horizontal lift)",
            `${formatOpt(metrics.sinus.graftVolumeCm3, 3)} cm³ (${formatOpt(metrics.sinus.graftVolumeMm3, 1)} mm³ · ${formatOpt(metrics.sinus.graftFractionPct, 1)}% of sinus)`,
          ],
        },
        { cells: ["Upper air threshold (CBCT grey value)", `${parameters.maxIntensity} CBCT grey value`] },
        { cells: ["Seed position (patient mm)", parameters.seedMm.map((v) => formatOpt(v, 1)).join(", ")] },
        { cells: ["Leak guard", leakGuard.passed ? "Passed (enclosed cavity)" : "Warning (see leak-guard warning above)"] },
        { cells: ["Watertight STL mesh (RAS mm)", `${analysis.mesh?.triangleCount?.toLocaleString() ?? "0"} triangles`] },
      ]
    : [
        { cells: ["Total airway volume", `${formatOpt(metrics.volumeCm3, 3)} cm³ (${formatOpt(metrics.volumeMm3, 1)} mm³)`] },
        { cells: ["Axial-plane Minimum Cross-Sectional Area (axial MCA)", `${formatOpt(metrics.mca?.areaMm2, 2)} mm²`], flag: "highlight" },
        { cells: ["Axial MCA Z-position", `${formatOpt(metrics.mca?.zMm, 2)} mm (slice ${metrics.mca?.sliceIndex ?? "—"})`] },
        { cells: ["AP diameter at axial MCA", `${formatOpt(metrics.mca?.apMm, 2)} mm`] },
        { cells: ["Lateral diameter at axial MCA", `${formatOpt(metrics.mca?.lateralMm, 2)} mm`] },
        { cells: ["Mean cross-sectional area", `${formatOpt(metrics.meanAreaMm2, 2)} mm²`] },
        { cells: ["Airway vertical height", `${formatOpt(metrics.heightMm, 2)} mm`] },
        { cells: ["Active Z bounds", `${formatOpt(parameters.activeZMinMm, 1)} to ${formatOpt(parameters.activeZMaxMm, 1)} mm`] },
        { cells: ["Upper air threshold (CBCT grey value)", `${parameters.maxIntensity} CBCT grey value`] },
        { cells: ["Seed position (patient mm)", parameters.seedMm.map((v) => formatOpt(v, 1)).join(", ")] },
        { cells: ["Leak guard", leakGuard.passed ? "Passed (enclosed cavity)" : "Warning (see leak-guard warning above)"] },
        { cells: ["Watertight STL mesh (RAS mm)", `${analysis.mesh?.triangleCount?.toLocaleString() ?? "0"} triangles`] },
      ];

  const mcaIdx = metrics.mca?.sliceIndex ?? -1;
  const profileRows = analysis.profile.map((row) => ({
    cells: [
      String(row.sliceIndex),
      formatOpt(row.zMm, 2),
      formatOpt(row.areaMm2, 2),
      formatOpt(row.apMm, 2),
      formatOpt(row.lateralMm, 2),
      String(row.voxelCount),
    ],
    flag: !isSinus && row.sliceIndex === mcaIdx ? "outlier" : undefined,
  }));

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    lead,
    banners,
    tables: [
      {
        caption: `${isSinus ? "Maxillary sinus volumetry" : "Pharyngeal airway volumetry"} (${inputName})`,
        headers: ["Metric", "Value"],
        rows: summaryRows,
        numeric: [1],
        headerNumeric: true,
      },
      {
        caption: `Axial cross-sectional area profile (${analysis.profile.length} slices)`,
        headers: ["Slice", "Z (mm)", "Area (mm²)", "AP (mm)", "Lateral (mm)", "Voxels"],
        rows: profileRows,
        numeric: [0, 1, 2, 3, 4, 5],
        headerNumeric: true,
      },
    ],
    notes:
      "Model & intensity notes: CBCT grey values are relative scanner intensities, not calibrated Hounsfield Units; airway and sinus volumes are sensitive to threshold selection, patient posture, and breathing phase. Virtual sinus-floor graft fill uses a full-sinus-width planar horizontal lift model with fractional voxel overlap (Uchida et al., 1998, J Oral Maxillofac Surg 56:1158–1163). Exported STL meshes use patient-space RAS mm coordinates. References: Guijarro-Martínez & Swennen (2011) Int J Oral Maxillofac Surg 40:1227–1237; Weissheimer et al. (2012) Am J Orthod Dentofacial Orthop 142:801–813; Ariji et al. (1994) Dentomaxillofac Radiol 23:163–168; Sahlstrand-Johnson et al. (2011) BMC Med Imaging 11:8. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
