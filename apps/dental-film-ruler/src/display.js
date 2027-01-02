// HTML report renderer for Dental Film Ruler inside section#report.nd-viewer-report.
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { DISCLAIMER } from "./config.js";

export function renderMeasurementReport(container, run, inputName) {
  const { measurement, calibration, settings, landmarks, extraPoints = [] } = run;
  const effectiveMag = Number(calibration.magnificationFactor ?? 1);

  const lead = measurement.calibrated
    ? `Calibrated (${calibration.kind}, ${calibration.pixelsPerMm.toFixed(3)} px/mm, mag ×${effectiveMag.toFixed(2)}) · |P1-P2| ${formatOpt(measurement.segments.p1p2.mm, 2, " mm")} · |P2-P3| ${formatOpt(measurement.segments.p2p3.mm, 2, " mm")} · |P1-P3| ${formatOpt(measurement.segments.p1p3.mm, 2, " mm")} · ∠P1-P2-P3 ${formatOpt(measurement.angles.p1p2p3.deg, 1, "°")}`
    : `Uncalibrated (pixel-only) · |P1-P2| ${formatOpt(measurement.segments.p1p2.px, 1, " px")} · |P2-P3| ${formatOpt(measurement.segments.p2p3.px, 1, " px")} · |P1-P3| ${formatOpt(measurement.segments.p1p3.px, 1, " px")} · ∠P1-P2-P3 ${formatOpt(measurement.angles.p1p2p3.deg, 1, "°")}`;

  const linearEntries = [
    measurement.segments.p1p2,
    measurement.segments.p2p3,
    measurement.segments.p1p3,
    ...measurement.segments.extra,
    measurement.polyline,
    ...(extraPoints.length > 0 ? [measurement.totalPolyline] : []),
    measurement.perimeter,
  ];

  const allPoints = [
    { id: "REF_1", role: "Calibration start", pt: landmarks.REF_1 },
    { id: "REF_2", role: "Calibration end", pt: landmarks.REF_2 },
    { id: "P1", role: "Measurement vertex 1", pt: landmarks.P1 },
    { id: "P2", role: "Measurement angle vertex 2", pt: landmarks.P2 },
    { id: "P3", role: "Measurement vertex 3", pt: landmarks.P3 },
    ...extraPoints.map((pt) => ({ id: pt.id, role: "Extra polyline point", pt })),
  ];

  renderDentalReport(container, {
    disclaimer: DISCLAIMER,
    lead,
    tables: [
      {
        caption: `Linear distances & perimeter (${inputName})`,
        headers: ["Measurement", "Calibrated (mm)", "Image pixels (px)", "Status"],
        numeric: [1, 2],
        rows: linearEntries.map((item) => ({
          cells: [
            item.label,
            measurement.calibrated ? formatOpt(item.mm, 3, " mm") : "—",
            formatOpt(item.px, 2, " px"),
            item.status,
          ],
          flag: item.id === "triangle_perimeter" ? "summary" : undefined,
        })),
      },
      {
        caption: "3-point interior angles (P1–P2–P3)",
        headers: ["Angle", "Degrees (°)", "Status"],
        numeric: [1],
        rows: [
          {
            cells: [
              "∠P1-P2-P3 (vertex P2)",
              formatOpt(measurement.angles.p1p2p3.deg, 2, "°"),
              measurement.angles.p1p2p3.status,
            ],
            flag: "primary",
          },
          {
            cells: [
              "∠P2-P1-P3 (vertex P1)",
              formatOpt(measurement.angles.p2p1p3.deg, 2, "°"),
              measurement.angles.p2p1p3.status,
            ],
          },
          {
            cells: [
              "∠P1-P3-P2 (vertex P3)",
              formatOpt(measurement.angles.p1p3p2.deg, 2, "°"),
              measurement.angles.p1p3p2.status,
            ],
          },
          {
            cells: [
              "Interior angle sum",
              formatOpt(measurement.angles.sumDeg, 2, "°"),
              measurement.angles.sumDeg !== null ? "verified-180" : "degenerate",
            ],
          },
        ],
      },
      {
        caption: "Spatial calibration provenance",
        headers: ["Field", "Value"],
        rows: [
          { cells: ["Requested mode", settings.calibrationMode] },
          { cells: ["Calibration kind", calibration.kind] },
          { cells: ["Effective scale", measurement.calibrated ? `${calibration.pixelsPerMm.toFixed(4)} px/mm (${calibration.mmPerPixel.toFixed(5)} mm/px)` : "Uncalibrated (px only)"] },
          { cells: ["Raw scale (pre-mag)", measurement.calibrated ? `${(calibration.rawPixelsPerMm ?? calibration.pixelsPerMm).toFixed(4)} px/mm` : "—"] },
          { cells: ["Effective magnification", `×${effectiveMag.toFixed(3)}`] },
          { cells: ["Reference plane", calibration.plane || settings.referencePlane || "—"] },
          { cells: ["Reference length", measurement.refLengthPx !== null ? `${measurement.refLengthPx.toFixed(2)} px${measurement.refLengthMm !== null ? ` (${measurement.refLengthMm.toFixed(3)} mm)` : ""}` : "—"] },
          { cells: ["Provenance note", calibration.note || "—"] },
        ],
      },
      {
        caption: "Landmark coordinates (image pixel space)",
        headers: ["Point", "Role", "x (px)", "y (px)"],
        numeric: [2, 3],
        rows: allPoints.map(({ id, role, pt }) => ({
          cells: [id, role, formatOpt(pt?.x, 2), formatOpt(pt?.y, 2)],
        })),
      },
    ],
    notes: measurement.warnings.length
      ? `${measurement.warnings.join(" ")} ${DISCLAIMER}`
      : DISCLAIMER,
  });
}
