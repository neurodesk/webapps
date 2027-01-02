// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { DENTAL_DISCLAIMER, renderDentalReport } from "@neurodesk/dental-core/report";

export function renderPanoramaReport(container, run, activeIndex = null) {
  const { reconstruction, inputName } = run;
  const { metrics, controlPointsMm, crossSections } = reconstruction;
  const idx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSec = crossSections[idx] ?? crossSections[0];

  const summaryRows = [
    ["Total arch length", `${metrics.totalArchLengthMm.toFixed(2)} mm`],
    ["Cross-section count", `${metrics.crossSectionCount}`],
    ["Active cross-section", `#${idx + 1} / ${metrics.crossSectionCount}`],
    ["Active arc position", `${activeSec.arcMm.toFixed(2)} mm`],
    ["Cross-section BL extent", `${metrics.crossSectionWidthMm.toFixed(1)} mm`],
    ["Cross-section SI extent", `${metrics.crossSectionHeightMm.toFixed(1)} mm`],
    ["Panoramic slab", `${metrics.slabThicknessMm.toFixed(1)} mm (${metrics.slabMode})`],
    ["Panoramic resolution", `${metrics.panoramaDims[0]} × ${metrics.panoramaDims[1]} px (${metrics.resampleStepMm} mm step)`],
    ["Volume dimensions", `${metrics.volumeDims.join(" × ")} voxels`],
    ["Volume spacing", `${metrics.volumeSpacingMm.map((v) => v.toFixed(3)).join(" × ")} mm`],
    ["Affine source", metrics.affineSource],
    ["Arch spline origin", metrics.archOrigin],
  ];

  const archRows = controlPointsMm.map((pt, index) => [
    `P${index + 1}`,
    pt[0].toFixed(2),
    pt[1].toFixed(2),
    pt[2].toFixed(2),
  ]);

  const sectionRows = crossSections.map((sec) => [
    `#${sec.index + 1}`,
    sec.arcMm.toFixed(1),
    `${sec.centerMm[0].toFixed(1)}, ${sec.centerMm[1].toFixed(1)}, ${sec.centerMm[2].toFixed(1)}`,
    `${sec.widthMm.toFixed(0)} × ${sec.heightMm.toFixed(0)}`,
    sec.stats.meanHu.toFixed(0),
    sec.stats.maxHu.toFixed(0),
    `${(sec.stats.boneFraction * 100).toFixed(1)}%`,
  ]);

  renderDentalReport(container, {
    disclaimer: DENTAL_DISCLAIMER,
    lead: `Arch length ${metrics.totalArchLengthMm.toFixed(1)} mm · ${metrics.crossSectionCount} cross-sections (${metrics.effectiveCrossSectionSpacingMm} mm interval) · Active #${idx + 1} at ${activeSec.arcMm.toFixed(1)} mm · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm slab`,
    banners: [
      {
        text: `Arch provenance: ${metrics.archProvenanceNote} Volume spacing: ${metrics.volumeSpacingMm.map((v) => v.toFixed(2)).join(" × ")} mm (${metrics.affineSource}).`,
        kind: "info",
      },
    ],
    tables: [
      {
        caption: `CBCT panoramic reconstruction metrics (${inputName})`,
        headers: ["Metric", "Value"],
        rows: summaryRows,
        numeric: [1],
        headerNumeric: true,
      },
      {
        caption: `Arch spline control points (${controlPointsMm.length} points, patient-space mm)`,
        headers: ["Point", "X (mm)", "Y (mm)", "Z (mm)"],
        rows: archRows,
        numeric: [1, 2, 3],
        headerNumeric: true,
      },
      {
        caption: `Perpendicular buccal-lingual cross-sections (${crossSections.length})`,
        headers: ["Section", "Arc (mm)", "Center (mm)", "BL × SI (mm)", "Mean HU", "Max HU", "Bone ≥300 HU"],
        rows: sectionRows,
        numeric: [1, 4, 5, 6],
        headerNumeric: true,
      },
    ],
    notes:
      "Citations: Angelopoulos C et al. (2008) J Oral Maxillofac Surg 66(10):2130–2135; Scarfe WC & Farman AG (2014) Oral Radiology: Principles and Interpretation, 7th ed., Mosby. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
