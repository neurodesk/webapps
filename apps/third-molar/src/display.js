// Structured HTML third molar risk report renderer for `#report` (.nd-viewer-report).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { POINT_LANDMARK_DEFS } from "./config.js";

export function renderRiskReport(container, run, inputName) {
  const { analysis } = run;
  const { winter, pellGregory, canal, roodShehab } = analysis;

  const metricRows = analysis.measures.map((m) => ({
    cells: [
      m.label,
      m.group,
      formatOpt(m.value, 2),
      m.unit,
      m.status,
      m.citation,
    ],
    flag:
      (m.id === "canal_wall_clearance" && canal.wallClearanceMm <= 0.2) ||
      (m.id === "rood_shehab_positive_count" && roodShehab.positiveCount > 0)
        ? "outlier"
        : undefined,
  }));

  const roodRows = roodShehab.signs.map((s) => ({
    cells: [s.label, s.category, s.status || (s.present ? "Present" : "Not marked")],
    flag: s.present ? "outlier" : undefined,
  }));

  const landmarkRows = POINT_LANDMARK_DEFS.map((def) => {
    const pt = analysis.landmarks[def.id];
    return {
      cells: [
        def.short,
        def.name,
        def.group,
        pt[0].toFixed(2),
        pt[1].toFixed(2),
        pt[2].toFixed(2),
      ],
    };
  });
  analysis.landmarks.canalPointsMm.forEach((pt, idx) => {
    landmarkRows.push({
      cells: [
        `IAN-${idx + 1}`,
        `Mandibular canal point ${idx + 1}`,
        "Mandibular canal",
        pt[0].toFixed(2),
        pt[1].toFixed(2),
        pt[2].toFixed(2),
      ],
    });
  });

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    lead: [
      `FDI #${analysis.toothFdi}`,
      `Winter ${winter.angleDeg >= 0 ? "+" : ""}${winter.angleDeg.toFixed(1)}° (${winter.classification})`,
      `Pell & Gregory Class ${pellGregory.ramusClass}, Level ${pellGregory.level}`,
      `Ganss ${pellGregory.ganssRatio.toFixed(2)}`,
      `Wall clearance ${canal.wallClearanceMm.toFixed(2)} mm (${canal.canalPosition})`,
    ],
    banners: [
      {
        kind: canal.wallClearanceMm <= 0.2 ? "warning" : "info",
        text:
          `Mandibular canal proximity: ${canal.proximityTier} · Centerline ${canal.centerlineDistanceMm.toFixed(2)} mm (radius ${canal.canalRadiusMm.toFixed(1)} mm)` +
          ` · Rood & Shehab signs: ${roodShehab.positiveCount}/${roodShehab.totalCount} marked.`,
      },
      ...(analysis.warnings || []).map((text) => ({ text, kind: "warning" })),
    ],
    tables: [
      {
        caption: `Third molar anatomical proximity & impaction metrics (${inputName} · FDI #${analysis.toothFdi})`,
        headers: ["Measure", "Domain", "Value", "Unit", "Classification / Status", "Reference"],
        rows: metricRows,
        numeric: [2],
        headerNumeric: true,
      },
      {
        caption: `Rood & Shehab (1990) 7-sign radiographic IAN proximity checklist (${roodShehab.positiveCount}/${roodShehab.totalCount} present)`,
        headers: ["Radiographic sign", "Category", "Finding"],
        rows: roodRows,
      },
      {
        caption: "3D patient-space landmarks (mm)",
        headers: ["ID", "Landmark", "Group", "X (mm)", "Y (mm)", "Z (mm)"],
        rows: landmarkRows,
        numeric: [3, 4, 5],
        headerNumeric: true,
      },
    ],
    notes:
      "References: Winter GB (1926); Pell GJ & Gregory GT (1933) Dent Dig 39:330–338; Ganss C et al. (1993) Oral Surg Oral Med Oral Pathol 76(6):688–693; Rood JP & Shehab BAA (1990) Br J Oral Maxillofac Surg 28(1):20–25; Tantanapornkul W et al. (2007) Oral Surg Oral Med Oral Pathol Oral Radiol Endod 103(2):253–259. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
