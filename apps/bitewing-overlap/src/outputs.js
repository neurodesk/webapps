// Pure CSV, annotated PNG File, and JSON provenance builders for Bitewing Contact Overlap.
import { baseStem, buildCsv, buildProvenanceReport } from "@neurodesk/dental-core";
import { APP } from "./config.js";

function num(value, decimals = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(decimals)) : "";
}

export function buildOverlapCsv(result, landmarkReview = null) {
  const headers = [
    "contact_id",
    "pair_fdi",
    "pair_display",
    "arch",
    "axis_mode",
    "span_a_px",
    "span_b_px",
    "span_a_mm",
    "span_b_mm",
    "overlap_px",
    "overlap_mm",
    "gap_px",
    "gap_mm",
    "overlap_pct_min",
    "overlap_pct_mean",
    "qc_grade",
    "overlap_mean_intensity",
    "single_crown_mean_intensity",
    "intensity_boost_ratio",
    "radiopacity_confirmed",
    "qc_note",
  ];

  const rows = result.contacts.map((c) => {
    const isInvalid = c.grade === "invalid";
    return [
      c.id,
      c.pairLabelFdi,
      c.pairLabel,
      c.arch,
      c.axisMode,
      num(c.spanAPx, 2),
      num(c.spanBPx, 2),
      num(c.spanAMm, 3),
      num(c.spanBMm, 3),
      isInvalid ? "" : num(c.overlapPx, 2),
      isInvalid ? "" : num(c.overlapMm, 3),
      isInvalid ? "" : num(c.gapPx, 2),
      isInvalid ? "" : num(c.gapMm, 3),
      isInvalid ? "" : num(c.normalizedByMinPct, 2),
      isInvalid ? "" : num(c.normalizedByMeanPct, 2),
      c.grade,
      isInvalid ? "" : num(c.meanOverlapIntensity, 2),
      isInvalid ? "" : num(c.meanSingleCrownIntensity, 2),
      isInvalid ? "" : num(c.intensityBoostRatio, 3),
      !isInvalid && c.overlapPx > 0 ? (c.radiopacityConfirmed ? "yes" : "no") : "n/a",
      c.qcNote,
    ];
  });

  if (landmarkReview?.hasUntouched) {
    rows.push([
      "landmark_review",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      landmarkReview.status,
      "",
      "",
      "",
      "n/a",
      landmarkReview.warning,
    ]);
  }
  if (!result.calibrated && result.calibration?.note && /template|anisotropic/i.test(result.calibration.note)) {
    rows.push([
      "calibration_provenance",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "uncalibrated",
      "",
      "",
      "",
      "n/a",
      result.calibration.note,
    ]);
  }

  return buildCsv(headers, rows);
}

export function buildProvenanceRecord(result, inputMeta, { contacts = [], ruler = null, landmarkReview = null } = {}) {
  const warnings = [];
  if (landmarkReview?.hasUntouched) {
    warnings.push(landmarkReview.warning);
  }
  if (!result.calibrated) {
    const calNote = result.calibration?.note;
    if (calNote && /template|anisotropic/i.test(calNote)) {
      warnings.push(calNote);
    } else {
      warnings.push("Spatial calibration not set; linear outputs are reported in pixels only.");
    }
  }
  if (result.summary.invalidCount > 0) {
    warnings.push(
      `${result.summary.invalidCount} contact(s) had a collapsed projected crown span (<2 px) and were marked invalid.`,
    );
  }
  if (result.summary.severeOverlapFlag) {
    warnings.push(
      `${result.summary.severeCount} contact(s) exceed the app-defined heuristic severe-overlap QC band (>15%): flagged for horizontal-angulation QC review.`,
    );
  }

  const landmarks = {
    contacts: contacts.map((c) => ({
      id: c.id,
      toothAFdi: c.toothAFdi,
      toothBFdi: c.toothBFdi,
      arch: c.arch,
      aLeft: { x: Number(c.aLeft.x.toFixed(2)), y: Number(c.aLeft.y.toFixed(2)) },
      aRight: { x: Number(c.aRight.x.toFixed(2)), y: Number(c.aRight.y.toFixed(2)) },
      bLeft: { x: Number(c.bLeft.x.toFixed(2)), y: Number(c.bLeft.y.toFixed(2)) },
      bRight: { x: Number(c.bRight.x.toFixed(2)), y: Number(c.bRight.y.toFixed(2)) },
    })),
    ...(ruler
      ? {
          ruler: {
            p1: { x: Number(ruler.p1.x.toFixed(2)), y: Number(ruler.p1.y.toFixed(2)) },
            p2: { x: Number(ruler.p2.x.toFixed(2)), y: Number(ruler.p2.y.toFixed(2)) },
            knownMm: ruler.knownMm,
          },
        }
      : {}),
  };

  const contactMetrics = result.contacts.map(({ geometry: _geometry, ...rest }) => rest);

  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: inputMeta?.name || "bitewing.png",
    imageWidth: result.width,
    imageHeight: result.height,
    calibration: result.calibration,
    notation: result.notation,
    parameters: {
      axisMode: result.axisMode,
      notation: result.notation,
      bandHalfPx: result.bandHalfPx,
      calibrationKind: result.calibration?.kind || "none",
      format: inputMeta?.format || "unknown",
    },
    landmarks,
    results: {
      summary: result.summary,
      ...(landmarkReview
        ? {
            landmarkReview: {
              status: landmarkReview.status,
              placedCount: landmarkReview.placedCount,
              totalCount: landmarkReview.totalCount,
              untouchedLandmarks: [...landmarkReview.untouchedLandmarks],
            },
          }
        : {}),
      contacts: contactMetrics,
    },
    warnings,
  });
}

export function buildOutputFiles(result, inputMeta, { annotatedPngBytes, contacts = [], ruler = null, landmarkReview = null } = {}) {
  const stem = baseStem(inputMeta?.name || "bitewing");
  const csvText = buildOverlapCsv(result, landmarkReview);
  const record = buildProvenanceRecord(result, inputMeta, { contacts, ruler, landmarkReview });
  const jsonText = `${JSON.stringify(record, null, 2)}\n`;

  const metricsFile = new File([csvText], `${stem}_bitewing_overlap.csv`, { type: "text/csv" });
  const annotatedFile = new File(
    [annotatedPngBytes instanceof Uint8Array ? annotatedPngBytes : new Uint8Array()],
    `${stem}_annotated.png`,
    { type: "image/png" },
  );
  const provenanceFile = new File([jsonText], `${stem}_provenance.json`, {
    type: "application/json",
  });

  return {
    record,
    files: {
      metrics: { description: "Overlap metrics (CSV)", file: metricsFile },
      annotated: { description: "Annotated radiograph (PNG)", file: annotatedFile },
      provenance: { description: "Provenance report (JSON)", file: provenanceFile },
    },
  };
}
