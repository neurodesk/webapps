// Output serializers for Mandible Indices:
// - metrics CSV (*_mandible_indices.csv)
// - profiles JSON (*_cortical_profiles.json)
// - annotated PNG (*_annotated.png)
// - provenance JSON (*_provenance.json)

import {
  baseStem,
  buildCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import {
  APP,
  HABETS_POSITIONING_CAVEAT,
  LATERALITY,
  PANORAMIC_MAGNIFICATION_CAVEAT,
} from "./config.js";

export function outputStem(filename) {
  return baseStem(filename || "panoramic-opg");
}

export function buildMandibleMetricsCsv(result, landmarkReview = null) {
  const headers = [
    "id",
    "label",
    "side",
    "group",
    "value",
    "unit",
    "value_px",
    "status",
    "citation",
  ];
  const rows = result.measures.map((m) => {
    const side = m.id.endsWith("_right")
      ? LATERALITY.R.label
      : m.id.endsWith("_left")
        ? LATERALITY.L.label
        : "Bilateral";
    return [
      m.id,
      m.label,
      side,
      m.group || "",
      Number.isFinite(m.value) ? Number(m.value.toFixed(4)) : "",
      m.unit || "",
      Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : "",
      m.status || "",
      m.citation || "",
    ];
  });

  // Append Klemetti MCI categorical observations
  rows.push([
    "mci_right",
    `Klemetti Mandibular Cortical Index (MCI) — ${LATERALITY.R.label}`,
    LATERALITY.R.label,
    "Mandibular Cortical Index (Klemetti)",
    result.mci.R.id,
    "class",
    "",
    result.mci.R.id === "unscored" ? "unscored" : "classified",
    "Klemetti et al. 1994",
  ]);
  rows.push([
    "mci_left",
    `Klemetti Mandibular Cortical Index (MCI) — ${LATERALITY.L.label}`,
    LATERALITY.L.label,
    "Mandibular Cortical Index (Klemetti)",
    result.mci.L.id,
    "class",
    "",
    result.mci.L.id === "unscored" ? "unscored" : "classified",
    "Klemetti et al. 1994",
  ]);

  if (landmarkReview?.hasUntouched) {
    rows.push([
      "landmark_review",
      "Landmark review status",
      "Bilateral",
      "Provenance",
      "",
      "",
      "",
      landmarkReview.status,
      landmarkReview.warning,
    ]);
  }

  return buildCsv(headers, rows);
}

export function buildCorticalProfilesPayload(result, inputMeta = {}) {
  return {
    schema: "neurodesk-mandible-cortical-profiles-v1",
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    lateralityConvention: result.summary.lateralityConvention,
    panoramicMagnificationCaveat: PANORAMIC_MAGNIFICATION_CAVEAT,
    input: {
      name: inputMeta.name || "",
      width: result.width,
      height: result.height,
    },
    calibration: result.calibration,
    autoRefineCortex: result.settings.autoRefineCortex,
    refinement: result.refinement,
    profiles: {
      R: result.profiles.R,
      L: result.profiles.L,
    },
  };
}

export function buildMandibleProvenance(result, inputMeta = {}) {
  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: inputMeta.name || "",
    imageWidth: result.width,
    imageHeight: result.height,
    calibration: result.calibration,
    notation: "radiological-laterality",
    parameters: {
      autoRefineCortex: result.settings.autoRefineCortex,
      pixelsPerMm: result.settings.pixelsPerMm,
      mciRight: result.settings.mciRight,
      mciLeft: result.settings.mciLeft,
    },
    landmarks: result.landmarks,
    results: {
      summary: result.summary,
      measures: result.measures,
      mci: {
        R: result.mci.R.id,
        L: result.mci.L.id,
      },
      refinement: result.refinement,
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
    warnings: result.warnings,
  });

  return {
    ...base,
    lateralityConvention: result.summary.lateralityConvention,
    panoramicMagnificationCaveat: PANORAMIC_MAGNIFICATION_CAVEAT,
    habetsPositioningCaveat: HABETS_POSITIONING_CAVEAT,
    manualLandmarks: result.manualLandmarks,
    inputMeta: {
      name: inputMeta.name || "",
      size: inputMeta.size ?? null,
      format: inputMeta.format || "",
    },
    references: [
      "Ledgerton D, Horner K, Devlin H, Worthington H. Radiomorphometric indices of the mandible in a British female population. Dentomaxillofac Radiol. 1999;28(3):173–181.",
      "Taguchi A, Tsuda M, Ohtsuka M, Kodama I, Sanada M, Nakamoto T, et al. Use of dental panoramic radiographs in identifying younger postmenopausal women with osteoporosis. Osteoporos Int. 2006;17(3):387–394.",
      "Benson BW, Prihoda TJ, Glass BJ. Variations in adult cortical bone mass as measured by a panoramic mandibular index. Oral Surg Oral Med Oral Pathol. 1991;71(3):349–356.",
      "Klemetti E, Kolmakov S, Kröger H. Pantomography in assessment of the osteoporosis risk group. Scand J Dent Res. 1994;102(1):68–72.",
      "Habets LLMH, Bezuur JN, Naeiji M, Hansson TL. The Orthopantomogram, an aid in diagnosis of temporomandibular joint problems. II. The vertical symmetry. J Oral Rehabil. 1988;15(5):465–471.",
    ],
  };
}

export function buildOutputFiles(result, inputMeta = {}, annotatedPngBytes = null) {
  const stem = outputStem(inputMeta.name);
  const csvText = buildMandibleMetricsCsv(result, inputMeta.landmarkReview ?? null);
  const profilesPayload = buildCorticalProfilesPayload(result, inputMeta);
  const record = buildMandibleProvenance(result, inputMeta);

  const metricsFile = new File([csvText], `${stem}_mandible_indices.csv`, {
    type: "text/csv",
  });
  const profilesFile = new File(
    [`${JSON.stringify(profilesPayload, null, 2)}\n`],
    `${stem}_cortical_profiles.json`,
    { type: "application/json" },
  );
  const provenanceFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    `${stem}_provenance.json`,
    { type: "application/json" },
  );

  const files = {
    metrics: {
      description: "Mandible indices (CSV)",
      file: metricsFile,
    },
    profiles: {
      description: "Cortical profiles (JSON)",
      file: profilesFile,
    },
  };

  if (annotatedPngBytes) {
    files.annotated = {
      description: "Annotated radiograph (PNG)",
      file: new File([annotatedPngBytes], `${stem}_annotated.png`, {
        type: "image/png",
      }),
    };
  }

  files.provenance = {
    description: "Provenance report (JSON)",
    file: provenanceFile,
  };

  return { record, profilesPayload, csvText, files };
}
