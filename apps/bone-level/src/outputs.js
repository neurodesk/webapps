// CSV, annotated PNG, and JSON provenance serializers for Bone Level.
import {
  DENTAL_DISCLAIMER,
  baseStem,
  buildCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { APP } from "./config.js";

function fmtNum(value, decimals = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(decimals)) : "";
}

/** Build structured CSV table of mesial, distal, and tooth-level bone-level measurements. */
export function boneLevelCsv(analysis, landmarkReview = null) {
  const headers = [
    "site",
    "tooth_fdi",
    "tooth_display",
    "notation",
    "metric",
    "value",
    "unit",
    "value_px",
    "reference_category",
    "notes",
  ];

  const rows = [];
  const toothFdi = analysis.tooth.fdi;
  const toothDisplay = analysis.tooth.active;
  const notation = analysis.tooth.notation;
  const calNote = analysis.calibration.kind !== "none"
    ? `${analysis.calibration.kind} (${analysis.calibration.pixelsPerMm.toFixed(3)} px/mm)`
    : "uncalibrated (px only)";

  for (const siteKey of ["mesial", "distal"]) {
    const site = analysis.sites[siteKey];
    if (!site) continue;
    if (site.status !== "complete") {
      rows.push([
        site.surface,
        toothFdi,
        toothDisplay,
        notation,
        "site_status",
        "incomplete",
        "",
        "",
        "",
        site.reason || "missing required landmarks",
      ]);
      continue;
    }

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "schei_bone_loss_percent",
      fmtNum(site.scheiPercent, 2),
      "%",
      fmtNum(site.effectiveLossPx, 2),
      site.rblBand?.referenceCategory ?? "",
      site.physiologicAllowanceApplied
        ? `physiologic allowance ${site.physiologicAllowanceMm.toFixed(2)} mm subtracted (raw ${site.rawScheiPercent.toFixed(2)}%)`
        : "raw Schei projection ratio",
    ]);

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "raw_schei_bone_loss_percent",
      fmtNum(site.rawScheiPercent, 2),
      "%",
      fmtNum(site.clampedCejToCrestPx, 2),
      "",
      site.crestPositionFlag,
    ]);

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "cej_to_crest_projected",
      site.calibrated ? fmtNum(site.cejToCrestMm, 2) : fmtNum(site.projectedCejToCrestPx, 2),
      site.calibrated ? "mm" : "px",
      fmtNum(site.projectedCejToCrestPx, 2),
      "",
      `Projected CEJ–crest (root axis); ${calNote}`,
    ]);

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "cej_to_crest_direct_euclidean",
      site.calibrated ? fmtNum(site.directCejToCrestMm, 2) : fmtNum(site.directCejToCrestPx, 2),
      site.calibrated ? "mm" : "px",
      fmtNum(site.directCejToCrestPx, 2),
      "",
      `Direct CEJ–crest (Euclidean); ${calNote}`,
    ]);

    if (site.physiologicAllowanceApplied) {
      rows.push([
        site.surface,
        toothFdi,
        toothDisplay,
        notation,
        "effective_bone_loss",
        fmtNum(site.effectiveLossMm, 2),
        "mm",
        fmtNum(site.effectiveLossPx, 2),
        "",
        `CEJ-crest minus ${site.physiologicAllowanceMm.toFixed(2)} mm allowance`,
      ]);
    }

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "root_length_cej_to_apex",
      site.calibrated ? fmtNum(site.rootLengthMm, 2) : fmtNum(site.rootLengthPx, 2),
      site.calibrated ? "mm" : "px",
      fmtNum(site.rootLengthPx, 2),
      "",
      calNote,
    ]);

    rows.push([
      site.surface,
      toothFdi,
      toothDisplay,
      notation,
      "crest_perpendicular_offset",
      site.calibrated ? fmtNum(site.perpendicularOffsetMm, 2) : fmtNum(site.perpendicularOffsetPx, 2),
      site.calibrated ? "mm" : "px",
      fmtNum(site.perpendicularOffsetPx, 2),
      "",
      "distance from crest point to CEJ-Apex line",
    ]);

    if (site.angularDefect) {
      rows.push([
        site.surface,
        toothFdi,
        toothDisplay,
        notation,
        "angular_defect_angle",
        fmtNum(site.angularDefect.angleDeg, 2),
        "deg",
        "",
        "",
        "angle CEJ-DefectBase-Crest",
      ]);
      rows.push([
        site.surface,
        toothFdi,
        toothDisplay,
        notation,
        "intrabony_defect_depth",
        site.calibrated
          ? fmtNum(site.angularDefect.intrabonyDepthMm, 2)
          : fmtNum(site.angularDefect.intrabonyDepthPx, 2),
        site.calibrated ? "mm" : "px",
        fmtNum(site.angularDefect.intrabonyDepthPx, 2),
        "",
        "projected depth from crest to defect base",
      ]);
    }

    if (site.rblAgeRatio) {
      rows.push([
        site.surface,
        toothFdi,
        toothDisplay,
        notation,
        "rbl_percent_per_age",
        fmtNum(site.rblAgeRatio.ratio, 3),
        "%/yr",
        "",
        site.rblAgeRatio.referenceCategory,
        `patient age ${analysis.settings.patientAgeYears} yr`,
      ]);
    }
  }

  rows.push([
    "tooth_summary",
    toothFdi,
    toothDisplay,
    notation,
    "worst_site_schei_bone_loss_percent",
    fmtNum(analysis.summary.maxScheiPercent, 2),
    "%",
    fmtNum(analysis.summary.maxCejToCrestPx, 2),
    analysis.summary.rblBand?.referenceCategory ?? "",
    `worst site: ${analysis.summary.worstSite}`,
  ]);

  if (analysis.summary.rblAgeRatio) {
    rows.push([
      "tooth_summary",
      toothFdi,
      toothDisplay,
      notation,
      "worst_site_rbl_percent_per_age",
      fmtNum(analysis.summary.rblAgeRatio.ratio, 3),
      "%/yr",
      "",
      analysis.summary.rblAgeRatio.referenceCategory,
      `patient age ${analysis.settings.patientAgeYears} yr`,
    ]);
  }

  if (landmarkReview?.hasUntouched) {
    rows.push([
      "provenance",
      toothFdi,
      toothDisplay,
      notation,
      "landmark_review",
      landmarkReview.status,
      "",
      "",
      "",
      landmarkReview.warning,
    ]);
  }

  return buildCsv(headers, rows);
}

/** Build structured JSON provenance report for Bone Level. */
export function boneLevelProvenance(analysis, inputMeta = {}) {
  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: inputMeta.name ?? "",
    imageWidth: analysis.imageWidth,
    imageHeight: analysis.imageHeight,
    calibration: analysis.calibration,
    notation: analysis.tooth.notation,
    parameters: analysis.settings,
    landmarks: analysis.landmarks,
    results: {
      tooth: analysis.tooth,
      sites: analysis.sites,
      summary: analysis.summary,
      ...(inputMeta?.landmarkReview
        ? {
            landmarkReview: {
              status: inputMeta.landmarkReview.status,
              placedCount: inputMeta.landmarkReview.placedCount,
              totalCount: inputMeta.landmarkReview.totalCount,
              untouchedLandmarks: [...inputMeta.landmarkReview.untouchedLandmarks],
            },
          }
        : {}),
    },
    warnings: analysis.warnings,
  });

  return {
    ...base,
    disclaimer: DENTAL_DISCLAIMER,
    input: {
      ...base.input,
      bytes: inputMeta.size ?? null,
      format: inputMeta.format ?? null,
    },
    references: analysis.references,
  };
}

/** Build all three declared downloadable File artifacts for createResultList and automation. */
export function buildOutputFiles(analysis, inputMeta, annotatedPngBytes) {
  const stem = baseStem(inputMeta?.name || "radiograph");
  const csvText = boneLevelCsv(analysis, inputMeta?.landmarkReview ?? null);
  const record = boneLevelProvenance(analysis, inputMeta);

  const metricsFile = new File([csvText], `${stem}_bone_level.csv`, { type: "text/csv" });
  const annotatedFile = new File([annotatedPngBytes], `${stem}_annotated.png`, { type: "image/png" });
  const provenanceFile = new File([`${JSON.stringify(record, null, 2)}\n`], `${stem}_provenance.json`, {
    type: "application/json",
  });

  return {
    record,
    files: {
      metrics: { description: "Bone level metrics (CSV)", file: metricsFile },
      annotated: { description: "Annotated radiograph (PNG)", file: annotatedFile },
      provenance: { description: "Provenance report (JSON)", file: provenanceFile },
    },
  };
}
