// Pure Node unit tests for Bone Level math, oracles, edge cases, notation, and exports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calibrationFromDicomMeta, uncalibrated } from "@neurodesk/dental-core/calibration";
import { generatePeriapicalBonePhantom } from "@neurodesk/dental-core/phantoms";
import {
  BoneLevelValidationError,
  analyzeBoneLevel,
  classifyRblAgeRatio,
  classifyRblBand,
  extractPhantomPreset,
  measureSite,
  resolveCalibration,
} from "../src/core/boneLevel.js";
import { CLINICAL_PERIAPICAL_101, isVerifiedPeriapical101 } from "../src/config.js";
import { boneLevelCsv, boneLevelProvenance } from "../src/outputs.js";

const phantom = generatePeriapicalBonePhantom();
const preset = extractPhantomPreset(phantom.truth);

test("synthetic periapical molar phantom oracle matches exact 25.0% (3.5 mm) mesial and 40.0% (5.6 mm) distal", () => {
  const result = analyzeBoneLevel({
    landmarks: preset.landmarks,
    settings: {
      toothFdi: preset.toothFdi,
      notation: "fdi",
      pixelsPerMm: preset.pixelsPerMm,
      physiologicAllowanceMm: 0,
      patientAgeYears: 0,
    },
    imageWidth: phantom.width,
    imageHeight: phantom.height,
  });

  assert.equal(result.tooth.fdi, "46");
  assert.equal(result.tooth.universal, "30");
  assert.equal(result.tooth.palmer, "LR6");
  assert.equal(result.tooth.active, "46");

  const { mesial, distal } = result.sites;
  assert.ok(Math.abs(mesial.scheiPercent - 25.0) < 1e-9);
  assert.ok(Math.abs(mesial.cejToCrestMm - 3.5) < 1e-9);
  assert.ok(Math.abs(mesial.rootLengthMm - 14.0) < 1e-9);
  assert.equal(mesial.rblBand.id, "band-ii");
  assert.equal(mesial.rblAgeRatio, null);

  assert.ok(Math.abs(distal.scheiPercent - 40.0) < 1e-9);
  assert.ok(Math.abs(distal.cejToCrestMm - 5.6) < 1e-9);
  assert.ok(Math.abs(distal.rootLengthMm - 14.0) < 1e-9);
  assert.equal(distal.rblBand.id, "band-iii-iv");

  assert.equal(result.summary.worstSite, "distal");
  assert.ok(Math.abs(result.summary.maxScheiPercent - 40.0) < 1e-9);
  assert.equal(result.summary.rblBand.id, "band-iii-iv");
  assert.equal(result.warnings.length, 0);
});

test("uncalibrated pixel mode never fabricates millimetres while preserving exact Schei %", () => {
  const result = analyzeBoneLevel({
    landmarks: preset.landmarks,
    settings: {
      toothFdi: 46,
      notation: "fdi",
      pixelsPerMm: 0,
      physiologicAllowanceMm: 1.5,
    },
    imageWidth: 512,
    imageHeight: 512,
  });

  assert.equal(result.calibration.kind, "none");
  assert.equal(result.calibration.pixelsPerMm, null);
  assert.equal(result.sites.mesial.calibrated, false);
  assert.equal(result.sites.mesial.cejToCrestMm, null);
  assert.equal(result.sites.mesial.rootLengthMm, null);
  assert.equal(result.sites.mesial.effectiveLossMm, null);
  assert.equal(result.sites.mesial.physiologicAllowanceApplied, false);
  assert.equal(result.summary.maxCejToCrestMm, null);
  assert.ok(Math.abs(result.sites.mesial.scheiPercent - 25.0) < 1e-9);
  assert.ok(Math.abs(result.sites.distal.scheiPercent - 40.0) < 1e-9);
  assert.ok(result.warnings.some((w) => w.includes("requires spatial calibration")));

  const csv = boneLevelCsv(result);
  assert.match(csv, /cej_to_crest_projected,35,px,35/);
  assert.doesNotMatch(csv, /cej_to_crest_projected,[^,]+,mm/);
});

test("calibrated physiologic CEJ-to-crest allowance subtracts offset from projected bone loss", () => {
  const result = analyzeBoneLevel({
    landmarks: preset.landmarks,
    settings: {
      toothFdi: 46,
      pixelsPerMm: 10.0,
      physiologicAllowanceMm: 2.0,
    },
    imageWidth: 512,
    imageHeight: 512,
  });

  // Mesial: 3.5 mm - 2.0 mm = 1.5 mm / 14.0 mm = 10.7143% -> Band I (<15%)
  assert.equal(result.sites.mesial.physiologicAllowanceApplied, true);
  assert.ok(Math.abs(result.sites.mesial.effectiveLossMm - 1.5) < 1e-9);
  assert.ok(Math.abs(result.sites.mesial.scheiPercent - (100 * 1.5) / 14.0) < 1e-9);
  assert.ok(Math.abs(result.sites.mesial.rawScheiPercent - 25.0) < 1e-9);
  assert.equal(result.sites.mesial.rblBand.id, "band-i");

  // Distal: 5.6 mm - 2.0 mm = 3.6 mm / 14.0 mm = 25.7143% -> Band II (15-33%)
  assert.ok(Math.abs(result.sites.distal.effectiveLossMm - 3.6) < 1e-9);
  assert.ok(Math.abs(result.sites.distal.scheiPercent - (100 * 3.6) / 14.0) < 1e-9);
  assert.equal(result.sites.distal.rblBand.id, "band-ii");
});

test("rejects degenerate CEJ == APEX or root length < 5 px with clear validation error", () => {
  assert.throws(
    () =>
      measureSite({
        site: "mesial",
        cej: { x: 200, y: 200 },
        crest: { x: 200, y: 240 },
        apex: { x: 200, y: 200 },
      }),
    (err) => err instanceof BoneLevelValidationError && /at least 5 px apart/.test(err.message),
  );

  assert.throws(
    () =>
      analyzeBoneLevel({
        landmarks: {
          ...preset.landmarks,
          D_APEX: { x: preset.landmarks.D_CEJ.x, y: preset.landmarks.D_CEJ.y + 4.9 },
        },
        settings: { toothFdi: 46, pixelsPerMm: 10 },
      }),
    (err) => err instanceof BoneLevelValidationError && /Distal CEJ and root apex/.test(err.message),
  );
});

test("flags coronal-to-CEJ and beyond-apex crests with warnings and clamped Schei %", () => {
  const coronal = measureSite({
    site: "mesial",
    cej: { x: 100, y: 200 },
    crest: { x: 100, y: 185 },
    apex: { x: 100, y: 300 },
  });
  assert.equal(coronal.crestPositionFlag, "coronal-to-cej");
  assert.equal(coronal.projectedCejToCrestPx, -15);
  assert.equal(coronal.scheiPercent, 0);
  assert.ok(coronal.warnings.some((w) => w.includes("coronal to CEJ")));

  const beyond = measureSite({
    site: "distal",
    cej: { x: 100, y: 200 },
    crest: { x: 100, y: 320 },
    apex: { x: 100, y: 300 },
  });
  assert.equal(beyond.crestPositionFlag, "beyond-apex");
  assert.equal(beyond.projectedCejToCrestPx, 120);
  assert.equal(beyond.scheiPercent, 100);
  assert.ok(beyond.warnings.some((w) => w.includes("apical to apex")));
});

test("rotated root axis projection and angular bony defect angle match exact trigonometry", () => {
  // 30-degree tilted root axis of length 100 px, crest projected 30 px along root and 20 px laterally,
  // defect base on root surface at 50 px along root -> triangle (crest-proj=30, lateral=20; defect=50, lateral=0)
  // gives right-angled defect base vector dx=20, dy=20 -> exact 45.0 deg angle!
  const theta = (30 * Math.PI) / 180;
  const ux = Math.sin(theta);
  const uy = Math.cos(theta);
  const nx = Math.cos(theta);
  const ny = -Math.sin(theta);

  const cej = { x: 200, y: 150 };
  const apex = { x: cej.x + 100 * ux, y: cej.y + 100 * uy };
  const crest = { x: cej.x + 30 * ux + 20 * nx, y: cej.y + 30 * uy + 20 * ny };
  const defect = { x: cej.x + 50 * ux, y: cej.y + 50 * uy };

  const result = analyzeBoneLevel({
    landmarks: {
      M_CEJ: cej,
      M_CREST: crest,
      M_APEX: apex,
      M_DEFECT: defect,
    },
    settings: { toothFdi: 36, notation: "universal", pixelsPerMm: 10 },
    imageWidth: 512,
    imageHeight: 512,
  });

  const m = result.sites.mesial;
  assert.equal(m.status, "complete");
  assert.equal(result.sites.distal.status, "incomplete");
  assert.ok(Math.abs(m.rootLengthPx - 100) < 1e-6);
  assert.ok(Math.abs(m.projectedCejToCrestPx - 30) < 1e-6);
  assert.ok(Math.abs(m.directCejToCrestPx - Math.hypot(30, 20)) < 1e-6);
  assert.ok(Math.abs(m.cejToCrestMm - 3.0) < 1e-6);
  assert.ok(Math.abs(m.directCejToCrestMm - Math.hypot(30, 20) / 10) < 1e-6);
  assert.ok(Math.abs(m.perpendicularOffsetPx - 20) < 1e-6);
  assert.ok(Math.abs(m.scheiPercent - 30.0) < 1e-6);
  assert.ok(Math.abs(m.angularDefect.angleDeg - 45.0) < 1e-6);
  assert.ok(Math.abs(m.angularDefect.intrabonyDepthMm - 2.0) < 1e-6);

  const csv = boneLevelCsv(result);
  assert.match(csv, /cej_to_crest_projected,3,mm,30,,Projected CEJ–crest \(root axis\)/);
  assert.match(csv, /cej_to_crest_direct_euclidean,3\.61,mm,36\.06,,Direct CEJ–crest \(Euclidean\)/);
});

test("tooth notation display converts canonical FDI 46 to Universal 30 and Palmer LR6", () => {
  for (const [notation, expected] of [
    ["fdi", "46"],
    ["universal", "30"],
    ["palmer", "LR6"],
  ]) {
    const res = analyzeBoneLevel({
      landmarks: preset.landmarks,
      settings: { toothFdi: 46, notation, pixelsPerMm: 10 },
    });
    assert.equal(res.tooth.fdi, "46");
    assert.equal(res.tooth.active, expected);
    assert.equal(res.tooth.notation, notation);
  }
});

test("2018 World Workshop RBL bands and %RBL/age ratio bands classify boundary values accurately", () => {
  assert.equal(classifyRblBand(14.9).id, "band-i");
  assert.equal(classifyRblBand(15.0).id, "band-ii");
  assert.equal(classifyRblBand(33.0).id, "band-ii");
  assert.equal(classifyRblBand(33.1).id, "band-iii-iv");

  assert.equal(classifyRblAgeRatio(40, 0), null);
  assert.equal(classifyRblAgeRatio(10, 50).id, "ratio-low"); // 0.20 < 0.25
  assert.equal(classifyRblAgeRatio(40, 50).id, "ratio-moderate"); // 0.80 in 0.25-1.0
  assert.equal(classifyRblAgeRatio(40, 30).id, "ratio-high"); // 1.33 > 1.0
});

test("CSV and JSON provenance serialize all metrics and non-diagnostic disclaimer", () => {
  const result = analyzeBoneLevel({
    landmarks: preset.landmarks,
    settings: {
      toothFdi: 46,
      notation: "palmer",
      pixelsPerMm: 10,
      patientAgeYears: 50,
    },
    imageWidth: 512,
    imageHeight: 512,
  });

  const csv = boneLevelCsv(result);
  assert.match(csv, /^site,tooth_fdi,tooth_display,notation,metric,value,unit,value_px,reference_category,notes/);
  assert.match(csv, /mesial,46,LR6,palmer,schei_bone_loss_percent,25,%/);
  assert.match(csv, /distal,46,LR6,palmer,schei_bone_loss_percent,40,%/);
  assert.match(csv, /distal,46,LR6,palmer,rbl_percent_per_age,0\.8,%\/yr/);

  const prov = boneLevelProvenance(result, { name: "synthetic-periapical-molar.png", size: 242623, format: "png" });
  assert.equal(prov.app, "bone-level");
  assert.equal(prov.disclaimer, "Research and educational tool only; not a medical device or clinical diagnosis.");
  assert.equal(prov.results.tooth.fdi, "46");
  assert.equal(prov.results.tooth.palmer, "LR6");
  assert.equal(prov.results.sites.mesial.scheiPercent, 25);
  assert.equal(prov.results.sites.distal.scheiPercent, 40);
});

test("preserves exact DICOM calibration provenance despite 4-decimal display rounding unless manually overridden", () => {
  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.143, 0.143] });
  const expectedPxPerMm = 1 / 0.143; // 6.993006993...
  const roundedDisplayPxPerMm = Number(dicomCal.pixelsPerMm.toFixed(4)); // 6.993

  assert.equal(dicomCal.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(dicomCal.pixelsPerMm - expectedPxPerMm) < 1e-12);
  assert.equal(roundedDisplayPxPerMm, 6.993);

  // Without manual override, rounded display value preserves exact DICOM provenance & unrounded scale.
  const preserved = resolveCalibration(roundedDisplayPxPerMm, dicomCal, { manualScaleOverride: false });
  assert.equal(preserved, dicomCal);
  assert.equal(preserved.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(preserved.pixelsPerMm - expectedPxPerMm) < 1e-12);

  const analysis = analyzeBoneLevel({
    landmarks: preset.landmarks,
    calibration: dicomCal,
    manualScaleOverride: false,
    settings: {
      toothFdi: 46,
      pixelsPerMm: roundedDisplayPxPerMm,
    },
    imageWidth: 512,
    imageHeight: 512,
  });
  assert.equal(analysis.calibration.kind, "dicom-pixel-spacing");
  assert.ok(Math.abs(analysis.calibration.pixelsPerMm - expectedPxPerMm) < 1e-12);
  assert.ok(Math.abs(analysis.sites.mesial.cejToCrestMm - 35 / expectedPxPerMm) < 1e-12);

  // Explicit manual override relabels as manual-px-per-mm or forces uncalibrated when set to 0.
  const overridden = resolveCalibration(8.5, dicomCal, { manualScaleOverride: true });
  assert.equal(overridden.kind, "manual-px-per-mm");
  assert.equal(overridden.pixelsPerMm, 8.5);

  const forcedUncal = resolveCalibration(0, dicomCal, { manualScaleOverride: true });
  assert.equal(forcedUncal.kind, "none");
  assert.equal(forcedUncal.pixelsPerMm, null);

  // When no DICOM spacing exists, pixelsPerMm === 0 returns uncalibrated.
  const noDicomUncal = resolveCalibration(0, uncalibrated());
  assert.equal(noDicomUncal.kind, "none");
  assert.equal(noDicomUncal.pixelsPerMm, null);
});

test("partial-site resilience computes complete distal site when mesial is incomplete and only fails if both are incomplete", () => {
  const partialResult = analyzeBoneLevel({
    landmarks: {
      M_CEJ: preset.landmarks.M_CEJ,
      M_APEX: preset.landmarks.M_APEX,
      // M_CREST intentionally omitted
      D_CEJ: preset.landmarks.D_CEJ,
      D_CREST: preset.landmarks.D_CREST,
      D_APEX: preset.landmarks.D_APEX,
    },
    settings: {
      toothFdi: 46,
      notation: "fdi",
      pixelsPerMm: 10,
    },
    imageWidth: 512,
    imageHeight: 512,
  });

  assert.equal(partialResult.sites.mesial.status, "incomplete");
  assert.deepEqual(partialResult.sites.mesial.missingLandmarks, ["M_CREST"]);
  assert.equal(partialResult.sites.distal.status, "complete");
  assert.ok(Math.abs(partialResult.sites.distal.scheiPercent - 40.0) < 1e-9);
  assert.equal(partialResult.summary.measuredSiteCount, 1);
  assert.equal(partialResult.summary.worstSite, "distal");
  assert.ok(partialResult.warnings.some((w) => w.includes("Mesial site is incomplete")));

  const csv = boneLevelCsv(partialResult);
  assert.match(csv, /mesial,46,46,fdi,site_status,incomplete/);
  assert.match(csv, /distal,46,46,fdi,schei_bone_loss_percent,40,%/);
  assert.doesNotMatch(csv, /NaN/);

  // Fails only when BOTH sites are incomplete.
  assert.throws(
    () =>
      analyzeBoneLevel({
        landmarks: {
          M_CEJ: preset.landmarks.M_CEJ,
          D_APEX: preset.landmarks.D_APEX,
        },
        settings: { toothFdi: 46, pixelsPerMm: 10 },
      }),
    (err) => err instanceof BoneLevelValidationError && /at least one complete site/.test(err.message),
  );
});

test("clinical periapical-101 starter landmarks follow maxillary FDI 21 orientation (apex superior to crest and CEJ)", () => {
  assert.equal(
    isVerifiedPeriapical101(CLINICAL_PERIAPICAL_101.filename, CLINICAL_PERIAPICAL_101.sha256),
    true,
  );
  assert.equal(isVerifiedPeriapical101("other.png", CLINICAL_PERIAPICAL_101.sha256), false);
  assert.equal(CLINICAL_PERIAPICAL_101.toothFdi, 21);

  const lm = CLINICAL_PERIAPICAL_101.landmarks;
  assert.ok(lm.M_APEX.y < lm.M_CREST.y && lm.M_CREST.y < lm.M_CEJ.y);
  assert.ok(lm.D_APEX.y < lm.D_CREST.y && lm.D_CREST.y < lm.D_CEJ.y);

  const res = analyzeBoneLevel({
    landmarks: lm,
    settings: { toothFdi: CLINICAL_PERIAPICAL_101.toothFdi, notation: "fdi", pixelsPerMm: 0 },
    imageWidth: 1145,
    imageHeight: 1400,
  });
  assert.equal(res.tooth.fdi, "21");
  assert.ok(res.sites.mesial.scheiPercent > 5 && res.sites.mesial.scheiPercent < 25);
  assert.ok(res.sites.distal.scheiPercent > 5 && res.sites.distal.scheiPercent < 25);
});
