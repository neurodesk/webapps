// Core deterministic alveolar bone-level & Schei radiographic bone-loss math.
// Pure ES module (safe in Node tests, main thread, and Web Workers).
import { angle3PointsDeg, dist2d, projectPointOnLine } from "@neurodesk/dental-core/geometry2d";
import {
  calibrationFromPixelsPerMm,
  isCalibrated,
  mmToPx,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import { describeTooth, formatTooth } from "@neurodesk/dental-core/notation";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import { MIN_ROOT_LENGTH_PX, readSettings } from "../config.js";

export class BoneLevelValidationError extends Error {
  constructor(message, site = null) {
    super(message);
    this.name = "BoneLevelValidationError";
    this.surface = site;
  }
}

function isValidPoint(pt) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

/**
 * Published 2018 World Workshop radiographic bone-loss (RBL) stage-band reference
 * categories (Tonetti et al. 2018). Framed strictly as reference categories, not diagnosis.
 */
export function classifyRblBand(scheiPercent) {
  if (!Number.isFinite(scheiPercent)) return null;
  if (scheiPercent < 15) {
    return {
      id: "band-i",
      band: "Band I (<15%)",
      third: "Coronal third (<15%)",
      referenceCategory: "2018 World Workshop RBL reference band I (<15%, coronal third)",
    };
  }
  if (scheiPercent <= 33) {
    return {
      id: "band-ii",
      band: "Band II (15–33%)",
      third: "Coronal third (15–33%)",
      referenceCategory: "2018 World Workshop RBL reference band II (15–33%, coronal third)",
    };
  }
  return {
    id: "band-iii-iv",
    band: "Band III–IV (>33%)",
    third: "Mid-to-apical third (>33%)",
    referenceCategory: "2018 World Workshop RBL reference band III–IV (>33%, mid-to-apical third)",
  };
}

/**
 * Published 2018 World Workshop %RBL / patient age reference ratio bands
 * (Tonetti et al. 2018). Returns null when patientAgeYears is omitted (0).
 */
export function classifyRblAgeRatio(scheiPercent, patientAgeYears) {
  if (!Number.isFinite(scheiPercent) || !Number.isFinite(patientAgeYears) || patientAgeYears <= 0) {
    return null;
  }
  const ratio = scheiPercent / patientAgeYears;
  if (ratio < 0.25) {
    return {
      ratio,
      id: "ratio-low",
      band: "<0.25",
      referenceCategory: "2018 World Workshop %RBL/age reference band A (<0.25)",
    };
  }
  if (ratio <= 1.0) {
    return {
      ratio,
      id: "ratio-moderate",
      band: "0.25–1.0",
      referenceCategory: "2018 World Workshop %RBL/age reference band B (0.25–1.0)",
    };
  }
  return {
    ratio,
    id: "ratio-high",
    band: ">1.0",
    referenceCategory: "2018 World Workshop %RBL/age reference band C (>1.0)",
  };
}

/**
 * Compute Schei projection bone loss, CEJ-to-crest distance, optional physiologic
 * allowance subtraction, and optional angular bony defect metrics for one interproximal site.
 */
export function measureSite({
  site,
  cej,
  crest,
  apex,
  defect = null,
  calibration = uncalibrated(),
  physiologicAllowanceMm = 0,
  patientAgeYears = 0,
}) {
  const siteLabel = site === "mesial" ? "Mesial" : "Distal";
  if (!isValidPoint(cej) || !isValidPoint(crest) || !isValidPoint(apex)) {
    throw new BoneLevelValidationError(
      `${siteLabel} site requires valid CEJ, alveolar crest, and root apex landmarks.`,
      site,
    );
  }

  const rootLengthPx = dist2d(cej, apex);
  if (!Number.isFinite(rootLengthPx) || rootLengthPx < MIN_ROOT_LENGTH_PX) {
    throw new BoneLevelValidationError(
      `${siteLabel} CEJ and root apex must be at least ${MIN_ROOT_LENGTH_PX} px apart (got ${rootLengthPx.toFixed(1)} px).`,
      site,
    );
  }

  const proj = projectPointOnLine(crest, cej, apex);
  if (!proj) {
    throw new BoneLevelValidationError(
      `${siteLabel} root axis CEJ → Apex is degenerate and cannot project alveolar crest.`,
      site,
    );
  }

  const warnings = [];
  const calibrated = isCalibrated(calibration);
  const projectedCejToCrestPx = proj.alongPx;
  const perpendicularOffsetPx = proj.distance;

  let crestPositionFlag = "on-root";
  if (projectedCejToCrestPx < 0) {
    crestPositionFlag = "coronal-to-cej";
    warnings.push(
      `${siteLabel} alveolar crest projects ${Math.abs(projectedCejToCrestPx).toFixed(1)} px coronal to CEJ; effective bone loss clamped to 0%.`,
    );
  } else if (projectedCejToCrestPx > rootLengthPx) {
    crestPositionFlag = "beyond-apex";
    warnings.push(
      `${siteLabel} alveolar crest projects ${(projectedCejToCrestPx - rootLengthPx).toFixed(1)} px apical to apex; percent bone loss clamped to 100%.`,
    );
  }

  const clampedCejToCrestPx = Math.max(0, Math.min(rootLengthPx, projectedCejToCrestPx));
  const rawScheiPercent = (100 * clampedCejToCrestPx) / rootLengthPx;

  let physiologicOffsetPx = 0;
  let physiologicAllowanceApplied = false;
  if (physiologicAllowanceMm > 0) {
    if (calibrated) {
      physiologicOffsetPx = mmToPx(physiologicAllowanceMm, calibration);
      physiologicAllowanceApplied = true;
    } else {
      warnings.push(
        `${siteLabel} physiologic CEJ–crest allowance (${physiologicAllowanceMm.toFixed(1)} mm) requires spatial calibration; raw Schei ratio reported.`,
      );
    }
  }

  const effectiveLossPx = Math.max(0, clampedCejToCrestPx - physiologicOffsetPx);
  const scheiPercent = (100 * effectiveLossPx) / rootLengthPx;

  const rootLengthMm = calibrated ? pxToMm(rootLengthPx, calibration) : null;
  const cejToCrestMm = calibrated ? pxToMm(projectedCejToCrestPx, calibration) : null;
  const directCejToCrestPx = dist2d(cej, crest);
  const directCejToCrestMm = calibrated ? pxToMm(directCejToCrestPx, calibration) : null;
  const effectiveLossMm = calibrated ? pxToMm(effectiveLossPx, calibration) : null;
  const perpendicularOffsetMm = calibrated ? pxToMm(perpendicularOffsetPx, calibration) : null;

  let angularDefect = null;
  if (isValidPoint(defect)) {
    const defectAngleDeg = angle3PointsDeg(cej, defect, crest);
    const defectProj = projectPointOnLine(defect, cej, apex);
    const defectAlongPx = defectProj ? defectProj.alongPx : null;
    const intrabonyDepthPx = defectAlongPx !== null ? Math.max(0, defectAlongPx - projectedCejToCrestPx) : null;
    if (defectAngleDeg === null) {
      warnings.push(`${siteLabel} defect base coincides with CEJ or crest; angular defect angle is unavailable.`);
    } else if (defectAlongPx !== null && defectAlongPx < projectedCejToCrestPx) {
      warnings.push(`${siteLabel} defect base lies coronal to the alveolar crest; intrabony depth clamped to 0.`);
    }
    angularDefect = {
      point: { x: defect.x, y: defect.y },
      angleDeg: defectAngleDeg,
      cejToDefectBasePx: defectAlongPx,
      cejToDefectBaseMm: calibrated && defectAlongPx !== null ? pxToMm(defectAlongPx, calibration) : null,
      intrabonyDepthPx,
      intrabonyDepthMm: calibrated && intrabonyDepthPx !== null ? pxToMm(intrabonyDepthPx, calibration) : null,
      defectFoot: defectProj ? defectProj.foot : null,
    };
  }

  const rblBand = classifyRblBand(scheiPercent);
  const rblAgeRatio = classifyRblAgeRatio(scheiPercent, patientAgeYears);

  return {
    site,
    surface: site,
    label: siteLabel,
    status: "complete",
    calibrated,
    landmarks: {
      cej: { x: cej.x, y: cej.y },
      crest: { x: crest.x, y: crest.y },
      apex: { x: apex.x, y: apex.y },
      ...(isValidPoint(defect) ? { defect: { x: defect.x, y: defect.y } } : {}),
    },
    crestFoot: proj.foot,
    projectionT: proj.t,
    crestPositionFlag,
    rootLengthPx,
    rootLengthMm,
    projectedCejToCrestPx,
    clampedCejToCrestPx,
    cejToCrestMm,
    directCejToCrestPx,
    directCejToCrestMm,
    perpendicularOffsetPx,
    perpendicularOffsetMm,
    physiologicAllowanceMm,
    physiologicOffsetPx,
    physiologicAllowanceApplied,
    effectiveLossPx,
    effectiveLossMm,
    rawScheiPercent,
    scheiPercent,
    rblBand,
    rblAgeRatio,
    angularDefect,
    warnings,
  };
}

function buildIncompleteSite(site, { cej, crest, apex, defect }) {
  const siteLabel = site === "mesial" ? "Mesial" : "Distal";
  const prefix = site === "mesial" ? "M" : "D";
  const missingLandmarks = [];
  const missingNames = [];
  if (!isValidPoint(cej)) {
    missingLandmarks.push(`${prefix}_CEJ`);
    missingNames.push("CEJ");
  }
  if (!isValidPoint(crest)) {
    missingLandmarks.push(`${prefix}_CREST`);
    missingNames.push("alveolar crest");
  }
  if (!isValidPoint(apex)) {
    missingLandmarks.push(`${prefix}_APEX`);
    missingNames.push("root apex");
  }
  const placed = {};
  if (isValidPoint(cej)) placed.cej = { x: cej.x, y: cej.y };
  if (isValidPoint(crest)) placed.crest = { x: crest.x, y: crest.y };
  if (isValidPoint(apex)) placed.apex = { x: apex.x, y: apex.y };
  if (isValidPoint(defect)) placed.defect = { x: defect.x, y: defect.y };
  const reason = `${siteLabel} site is incomplete (missing ${missingNames.join(", ")}).`;
  return {
    site,
    surface: site,
    label: siteLabel,
    status: "incomplete",
    missingLandmarks,
    reason,
    landmarks: placed,
    warnings: missingLandmarks.length < 3 ? [reason] : [],
  };
}

/**
 * Resolve effective calibration:
 * - When `manualScaleOverride` is false and `baseCalibration` is already calibrated
 *   (e.g. DICOM PixelSpacing / ImagerPixelSpacing or synthetic phantom), preserve
 *   `baseCalibration` verbatim without rounding loss or provenance relabelling.
 * - Otherwise (manual override or no base DICOM spacing): positive finite `pixelsPerMm`
 *   creates a manual calibration, and `pixelsPerMm === 0` returns uncalibrated.
 */
export function resolveCalibration(
  pixelsPerMm,
  baseCalibration = null,
  { manualScaleOverride = false } = {},
) {
  if (!manualScaleOverride && isCalibrated(baseCalibration)) {
    return baseCalibration;
  }
  if (Number.isFinite(pixelsPerMm) && pixelsPerMm > 0) {
    return calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "image plane",
      note: `Manual spatial scale (${pixelsPerMm} px/mm)`,
    });
  }
  return uncalibrated("Uncalibrated radiograph; distances reported in pixels and ratios in %.");
}

/**
 * Run complete mesial + distal alveolar bone-level analysis for a single tooth.
 */
export function analyzeBoneLevel(
  {
    landmarks = {},
    calibration: baseCalibration = null,
    manualScaleOverride = false,
    settings: rawSettings = {},
    imageWidth = 0,
    imageHeight = 0,
  },
  { onProgress = null } = {},
) {
  onProgress?.(0.15, "Validating tooth settings and landmarks…");
  const settings = readSettings(rawSettings);
  const mergedLandmarks = settings.landmarksOverride
    ? { ...landmarks, ...settings.landmarksOverride }
    : { ...landmarks };

  const calibration = resolveCalibration(settings.pixelsPerMm, baseCalibration, {
    manualScaleOverride,
  });
  const toothMeta = describeTooth(settings.toothFdi);
  const toothDisplay = {
    fdi: formatTooth(settings.toothFdi, "fdi"),
    universal: formatTooth(settings.toothFdi, "universal"),
    palmer: formatTooth(settings.toothFdi, "palmer"),
    active: formatTooth(settings.toothFdi, settings.notation),
    notation: settings.notation,
    name: toothMeta.name,
  };

  const hasCompleteMesial =
    isValidPoint(mergedLandmarks.M_CEJ) &&
    isValidPoint(mergedLandmarks.M_CREST) &&
    isValidPoint(mergedLandmarks.M_APEX);
  const hasCompleteDistal =
    isValidPoint(mergedLandmarks.D_CEJ) &&
    isValidPoint(mergedLandmarks.D_CREST) &&
    isValidPoint(mergedLandmarks.D_APEX);

  if (!hasCompleteMesial && !hasCompleteDistal) {
    throw new BoneLevelValidationError(
      "Place at least one complete site (CEJ, alveolar crest, and root apex) before measuring.",
    );
  }

  onProgress?.(0.45, "Projecting mesial and distal alveolar crests onto root axes…");
  const sites = {};
  const warnings = [];

  if (hasCompleteMesial) {
    sites.mesial = measureSite({
      site: "mesial",
      cej: mergedLandmarks.M_CEJ,
      crest: mergedLandmarks.M_CREST,
      apex: mergedLandmarks.M_APEX,
      defect: mergedLandmarks.M_DEFECT,
      calibration,
      physiologicAllowanceMm: settings.physiologicAllowanceMm,
      patientAgeYears: settings.patientAgeYears,
    });
    warnings.push(...sites.mesial.warnings);
  } else {
    sites.mesial = buildIncompleteSite("mesial", {
      cej: mergedLandmarks.M_CEJ,
      crest: mergedLandmarks.M_CREST,
      apex: mergedLandmarks.M_APEX,
      defect: mergedLandmarks.M_DEFECT,
    });
    warnings.push(...sites.mesial.warnings);
  }

  if (hasCompleteDistal) {
    sites.distal = measureSite({
      site: "distal",
      cej: mergedLandmarks.D_CEJ,
      crest: mergedLandmarks.D_CREST,
      apex: mergedLandmarks.D_APEX,
      defect: mergedLandmarks.D_DEFECT,
      calibration,
      physiologicAllowanceMm: settings.physiologicAllowanceMm,
      patientAgeYears: settings.patientAgeYears,
    });
    warnings.push(...sites.distal.warnings);
  } else {
    sites.distal = buildIncompleteSite("distal", {
      cej: mergedLandmarks.D_CEJ,
      crest: mergedLandmarks.D_CREST,
      apex: mergedLandmarks.D_APEX,
      defect: mergedLandmarks.D_DEFECT,
    });
    warnings.push(...sites.distal.warnings);
  }

  onProgress?.(0.85, "Summarizing tooth-level radiographic bone-loss reference categories…");
  const measuredSites = Object.values(sites).filter((s) => s.status === "complete");
  const worstSite = measuredSites.reduce((best, cur) =>
    cur.scheiPercent > best.scheiPercent ? cur : best,
  );

  const summary = {
    measuredSiteCount: measuredSites.length,
    worstSite: worstSite.surface,
    worstSiteLabel: worstSite.label,
    maxScheiPercent: worstSite.scheiPercent,
    maxRawScheiPercent: Math.max(...measuredSites.map((s) => s.rawScheiPercent)),
    maxCejToCrestPx: Math.max(...measuredSites.map((s) => s.projectedCejToCrestPx)),
    maxCejToCrestMm: isCalibrated(calibration)
      ? Math.max(...measuredSites.map((s) => s.cejToCrestMm))
      : null,
    maxDirectCejToCrestPx: Math.max(...measuredSites.map((s) => s.directCejToCrestPx)),
    maxDirectCejToCrestMm: isCalibrated(calibration)
      ? Math.max(...measuredSites.map((s) => s.directCejToCrestMm))
      : null,
    rblBand: classifyRblBand(worstSite.scheiPercent),
    rblAgeRatio: classifyRblAgeRatio(worstSite.scheiPercent, settings.patientAgeYears),
  };

  onProgress?.(1, "Alveolar bone-level analysis complete");

  return {
    imageWidth,
    imageHeight,
    tooth: toothDisplay,
    settings: {
      toothFdi: settings.toothFdi,
      notation: settings.notation,
      pixelsPerMm: isCalibrated(calibration) ? calibration.pixelsPerMm : 0,
      physiologicAllowanceMm: settings.physiologicAllowanceMm,
      patientAgeYears: settings.patientAgeYears,
    },
    calibration,
    landmarks: mergedLandmarks,
    sites,
    summary,
    warnings,
    disclaimer: DENTAL_DISCLAIMER,
    references: [
      "Schei O, Waerhaug J, Lovdal A, Arno A. Alveolar bone loss as related to oral hygiene and age. J Periodontol. 1959;30(1):7–16.",
      "Tonetti MS, Greenwell H, Kornman KS. Staging and grading of periodontitis: Framework and proposal of a new classification and case definition. J Periodontol. 2018;89(Suppl 1):S159–S172.",
    ],
  };
}

/**
 * Convert generatePeriapicalBonePhantom().truth into Bone Level landmark state.
 */
export function extractPhantomPreset(truth) {
  return {
    toothFdi: truth.sites.mesial.toothFdi,
    pixelsPerMm: truth.pixelsPerMm,
    landmarks: {
      M_CEJ: { ...truth.sites.mesial.cej },
      M_CREST: { ...truth.sites.mesial.crest },
      M_APEX: { ...truth.sites.mesial.apex },
      D_CEJ: { ...truth.sites.distal.cej },
      D_CREST: { ...truth.sites.distal.crest },
      D_APEX: { ...truth.sites.distal.apex },
    },
  };
}
