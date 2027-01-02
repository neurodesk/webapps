// Structured HTML report renderer for Arch Analysis (`#report`).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { LOWER_FDIS, UPPER_FDIS } from "./config.js";

const fmtOpt = (val, digits = 2, suffix = "") => formatOpt(val, digits, suffix, "Not measured");

export function renderArchAnalysisReport(container, result, upperName, lowerName) {
  const widthRows = UPPER_FDIS.map((uFdi, idx) => {
    const lFdi = LOWER_FDIS[idx];
    return {
      cells: [
        uFdi,
        fmtOpt(result.toothWidths[uFdi], 2),
        result.provenanceStatus.widthSources[uFdi],
        lFdi,
        fmtOpt(result.toothWidths[lFdi], 2),
        result.provenanceStatus.widthSources[lFdi],
      ],
    };
  });

  renderDentalReport(container, {
    disclaimer: result.disclaimer,
    lead: [
      `Bolton Ant ${fmtOpt(result.bolton.anteriorRatioPct, 2, "%")}`,
      `Overall ${fmtOpt(result.bolton.overallRatioPct, 2, "%")}`,
      `Little's Index ${fmtOpt(result.little.indexMm, 2, " mm")}`,
      `Curve of Spee ${fmtOpt(result.lower.speeMeanMm, 2, " mm")}`,
    ],
    banners: (result.warnings || []).map((text) => ({ text, kind: "info" })),
    tables: [
      {
        caption: `3D digital model orthodontic summary (${upperName} + ${lowerName})`,
        headers: ["Metric", "Value", "Unit", "Norm / Reference", "Interpretation"],
        numeric: [1],
        headerNumeric: true,
        rows: [
          {
            cells: [
              "Bolton Anterior Ratio (33–43 / 13–23)",
              fmtOpt(result.bolton.anteriorRatioPct, 2),
              "%",
              "77.2 ± 1.65%",
              result.bolton.anteriorRatioPct !== null
                ? `${result.bolton.anteriorExcessMm.toFixed(2)} mm ${result.bolton.anteriorExcessArch} excess (z = ${result.bolton.anteriorZScore.toFixed(2)})`
                : "Place M/D contacts or enter widths for 13–23 & 43–33",
            ],
            flag: result.bolton.anteriorZScore !== null && Math.abs(result.bolton.anteriorZScore) > 2 ? "outlier" : undefined,
          },
          {
            cells: [
              "Bolton Overall Ratio (36–46 / 16–26)",
              fmtOpt(result.bolton.overallRatioPct, 2),
              "%",
              "91.3 ± 1.91%",
              result.bolton.overallRatioPct !== null
                ? `${result.bolton.overallExcessMm.toFixed(2)} mm ${result.bolton.overallExcessArch} excess (z = ${result.bolton.overallZScore.toFixed(2)})`
                : "Place M/D contacts or enter widths for all 12+12 teeth",
            ],
            flag: result.bolton.overallZScore !== null && Math.abs(result.bolton.overallZScore) > 2 ? "outlier" : undefined,
          },
          {
            cells: ["Little's Irregularity Index (43–33)", fmtOpt(result.little.indexMm, 2), "mm", "0–1 mm ideal", result.little.category],
          },
          {
            cells: [
              "Maxillary intercanine / intermolar width",
              `${fmtOpt(result.upper.intercanineWidthMm, 2)} / ${fmtOpt(result.upper.intermolarWidthMm, 2)}`,
              "mm",
              "—",
              result.upper.archLengthDiscrepancyMm !== null
                ? `ALD: ${result.upper.archLengthDiscrepancyMm >= 0 ? "+" : ""}${result.upper.archLengthDiscrepancyMm.toFixed(2)} mm`
                : "ALD: Not measured",
            ],
          },
          {
            cells: [
              "Mandibular intercanine / intermolar width",
              `${fmtOpt(result.lower.intercanineWidthMm, 2)} / ${fmtOpt(result.lower.intermolarWidthMm, 2)}`,
              "mm",
              "—",
              result.lower.archLengthDiscrepancyMm !== null
                ? `ALD: ${result.lower.archLengthDiscrepancyMm >= 0 ? "+" : ""}${result.lower.archLengthDiscrepancyMm.toFixed(2)} mm`
                : "ALD: Not measured",
            ],
          },
          {
            cells: [
              "Curve of Spee depth (L / R / Mean)",
              result.lower.speeMeanMm !== null
                ? `${result.lower.speeLeftMm.toFixed(2)} / ${result.lower.speeRightMm.toFixed(2)} / ${result.lower.speeMeanMm.toFixed(2)}`
                : "Not measured",
              "mm",
              "1.5–2.0 mm",
              result.lower.speeReference
                ? `Anatomical occlusal frame (${result.lower.speeReference})`
                : "Place lower incisor, premolar, and molar cusps",
            ],
          },
        ],
      },
      {
        caption: "Mesiodistal tooth widths (mm) & provenance",
        headers: ["Upper FDI", "Upper Width", "Source", "Lower FDI", "Lower Width", "Source"],
        rows: widthRows,
        numeric: [1, 4],
        headerNumeric: true,
      },
    ],
    notes:
      "Citations: Bolton WA (1958) Angle Orthod 28(3):113–130; Little RM (1975) Am J Orthod 68(5):554–563; Andrews LF (1972) Am J Orthod 62(3):296–309. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
