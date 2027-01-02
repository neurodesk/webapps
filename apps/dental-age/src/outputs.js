// Output serializers for Dental Age (frozen snapshot generated at Run time):
// - dental-age-annotated.png (annotated OPG with tooth labels, stages, and open-apex bars)
// - dental-age-report.json (Willems, Cameriere, Mincer, residuals, caveats, provenance)
// - dental-age-teeth.csv (per-tooth FDI, stage, Willems contribution, L_px, A_px, x_i, closed)

import { formatTooth } from "@neurodesk/dental-core/notation";
import { buildCsv, buildDentalOutputs, buildProvenanceReport } from "@neurodesk/dental-core/report";
import { buildLandmarkReviewRecord } from "@neurodesk/dental-core/landmarks";
import { APP, LATERALITY } from "./config.js";
import { CITATIONS, MINCER_APPROXIMATION_LABEL, RIGHT_SIDE_SUBSTITUTION_NOTE } from "./core/dentalAge.js";

export const OUTPUT_FILENAMES = Object.freeze({
  annotated: "dental-age-annotated.png",
  report: "dental-age-report.json",
  teeth: "dental-age-teeth.csv",
});

export function buildTeethCsv(estimate, landmarkReview = null) {
  const headers = [
    "fdi",
    "universal",
    "palmer",
    "anatomy",
    "roots",
    "demirjian_stage",
    "willems_contribution_years",
    "willems_out_of_table",
    "length_px",
    "open_apex_px",
    "normalized_ratio_xi",
    "apex_closed",
  ];
  const rows = estimate.perTooth.map((t) => [
    t.fdi,
    formatTooth(Number(t.fdi), "universal"),
    formatTooth(Number(t.fdi), "palmer"),
    t.shortName,
    t.roots,
    t.stage,
    Number(t.willemsContributionYears.toFixed(4)),
    t.willemsOutOfTable ? "true" : "false",
    Number(t.lengthPx.toFixed(2)),
    Number(t.openApexPx.toFixed(2)),
    Number(t.xi.toFixed(6)),
    t.closed ? "true" : "false",
  ]);
  if (landmarkReview?.hasUntouched) {
    rows.push([
      "landmark_review",
      "",
      "",
      landmarkReview.warning,
      "",
      landmarkReview.status,
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
  }
  return buildCsv(headers, rows);
}

export function buildDentalAgeReportPayload({
  estimate,
  teethSnapshot,
  landmarkReview = null,
  settings,
  inputMeta,
  calibration,
}) {
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);
  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: inputMeta?.name || "",
    imageWidth: inputMeta?.width ?? 0,
    imageHeight: inputMeta?.height ?? 0,
    calibration: calibration || { kind: "none", pixelsPerMm: null },
    notation: "fdi",
    parameters: {
      sex: settings.sex,
      chronologicalAgeYears: settings.chronologicalAgeYears,
      thirdMolarStage: settings.thirdMolarStage,
      thirdMolarJaw: settings.thirdMolarJaw,
    },
    landmarks: teethSnapshot,
    results: {
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      willems: estimate.willems,
      cameriere: estimate.cameriere,
      mincer: estimate.mincer,
      residuals: estimate.residuals,
      perTooth: estimate.perTooth,
    },
    warnings: estimate.warnings,
  });

  return {
    ...base,
    lateralityConvention: {
      patientRight: LATERALITY.R.label,
      patientLeft: LATERALITY.L.label,
    },
    rightSideSubstitutionNote: RIGHT_SIDE_SUBSTITUTION_NOTE,
    mincerApproximationLabel: MINCER_APPROXIMATION_LABEL,
    inputMeta: {
      name: inputMeta?.name || "",
      size: inputMeta?.size ?? null,
      format: inputMeta?.format || "",
      sha256: inputMeta?.sha256 || "",
      verifiedSyntheticPhantom: Boolean(inputMeta?.isVerifiedPhantom),
    },
    references: [...CITATIONS],
  };
}

export function buildOutputFiles({
  estimate,
  teethSnapshot,
  landmarkReview = null,
  settings,
  inputMeta,
  calibration,
  annotatedPngBytes = null,
}) {
  const csvText = buildTeethCsv(estimate, landmarkReview);
  const reportPayload = buildDentalAgeReportPayload({
    estimate,
    teethSnapshot,
    landmarkReview,
    settings,
    inputMeta,
    calibration,
  });

  const entries = [];
  if (annotatedPngBytes) {
    entries.push({
      role: "annotated",
      description: "Annotated OPG (PNG)",
      filename: OUTPUT_FILENAMES.annotated,
      kind: "png",
      content: annotatedPngBytes,
    });
  }
  entries.push(
    {
      role: "summary",
      description: "Dental age report (JSON)",
      filename: OUTPUT_FILENAMES.report,
      kind: "json",
      content: reportPayload,
    },
    {
      role: "teeth",
      description: "Per-tooth measurements (CSV)",
      filename: OUTPUT_FILENAMES.teeth,
      kind: "csv",
      content: csvText,
    },
  );

  const { files } = buildDentalOutputs(entries);
  return { reportPayload, csvText, files };
}
