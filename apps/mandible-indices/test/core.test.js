// Pure scientific unit tests for Mandible Indices:
// exact Mental Index (MCW), Panoramic Mandibular Index (PMI), Ramus height asymmetry
// (Co–Go, Habets-type index; exact zero symmetry & strict side-swap sign reversal), uncalibrated pixel mode,
// automatic perpendicular gradient-extrema cortical border refinement vs manual preservation,
// Klemetti MCI classes, and output serializers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePngRadiograph } from "@neurodesk/dental-core/raster";
import { generatePanoramicPhantom } from "@neurodesk/dental-core/phantoms";
import { CLINICAL_STS2D_OPG, isVerifiedClinicalSts2dOpg } from "../src/config.js";
import {
  analyzeMandibleIndices,
  detectCorticalBand,
  sampleCorticalProfile,
} from "../src/core/mandible.js";
import {
  buildCorticalProfilesPayload,
  buildMandibleMetricsCsv,
  buildMandibleProvenance,
  buildOutputFiles,
} from "../src/outputs.js";

const phantom = generatePanoramicPhantom();
const decodedPhantom = await decodePngRadiograph(phantom.png);

test("synthetic OPG phantom yields exact Right MI = 4.0 mm, Left MI = 3.0 mm, exact PMI, and Habets asymmetry", () => {
  const result = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: phantom.truth.landmarks,
    settings: {
      autoRefineCortex: false,
      pixelsPerMm: phantom.truth.pixelsPerMm,
      mciRight: "C1",
      mciLeft: "C2",
    },
  });

  // Exact Mental Index (MCW): Right = 12 px / 3.0 = 4.0 mm, Left = 9 px / 3.0 = 3.0 mm
  assert.equal(result.summary.calibrated, true);
  assert.equal(result.summary.unit, "mm");
  assert.ok(Math.abs(result.summary.right.mentalIndex - 4.0) < 1e-9);
  assert.ok(Math.abs(result.summary.left.mentalIndex - 3.0) < 1e-9);
  assert.ok(Math.abs(result.summary.right.mentalIndexPx - 12.0) < 1e-9);
  assert.ok(Math.abs(result.summary.left.mentalIndexPx - 9.0) < 1e-9);
  assert.ok(Math.abs(result.summary.bilateral.meanMentalIndex - 3.5) < 1e-9);

  // Exact PMI: Right = 12 / 52, Left = 9 / 52 (calibration-independent)
  assert.ok(Math.abs(result.summary.right.pmi - 12 / 52) < 1e-9);
  assert.ok(Math.abs(result.summary.left.pmi - 9 / 52) < 1e-9);
  assert.ok(Math.abs(result.summary.bilateral.meanPmi - 10.5 / 52) < 1e-9);

  // Exact Ramus Heights & Habets asymmetry:
  // R_CO=(112,78) -> R_GO=(132,244): hypot(20, 166)
  // L_CO=(656,66) -> L_GO=(636,244): hypot(-20, 178)
  const expectedRightRamusPx = Math.hypot(20, 166);
  const expectedLeftRamusPx = Math.hypot(-20, 178);
  const expectedHabetsSigned =
    (100 * (expectedRightRamusPx - expectedLeftRamusPx)) /
    (expectedRightRamusPx + expectedLeftRamusPx);

  assert.ok(Math.abs(result.summary.right.ramusHeightPx - expectedRightRamusPx) < 1e-9);
  assert.ok(Math.abs(result.summary.left.ramusHeightPx - expectedLeftRamusPx) < 1e-9);
  assert.ok(Math.abs(result.summary.bilateral.habetsSignedPct - expectedHabetsSigned) < 1e-9);
  assert.ok(Math.abs(result.summary.bilateral.habetsAbsPct - Math.abs(expectedHabetsSigned)) < 1e-9);
  assert.ok(result.summary.bilateral.habetsSignedPct < 0, "Left ramus is taller, so signed Habets is negative");
  assert.equal(result.summary.bilateral.exceedsHabets3Pct, true, "Asymmetry magnitude > 3%");

  // Klemetti MCI preserved
  assert.equal(result.mci.R.id, "C1");
  assert.equal(result.mci.L.id, "C2");
  assert.equal(result.summary.right.laterality, "Patient Right (Image Left)");
  assert.equal(result.summary.left.laterality, "Patient Left (Image Right)");

  // Manual landmarks preserved strictly untouched when autoRefineCortex is false
  assert.deepEqual(result.landmarks, phantom.truth.landmarks);
  assert.equal(result.refinement.enabled, false);
  assert.equal(result.refinement.R.applied, false);
  assert.equal(result.refinement.L.applied, false);

  // Panoramic magnification and Habets head positioning caveats always included
  assert.ok(result.warnings.some((w) => /magnification/i.test(w)));
  assert.ok(result.warnings.some((w) => /Habets et al\. \(1988\)/i.test(w) && /6%/.test(w)));

  // Accurate Co–Go ramus height asymmetry naming (no inaccurate condylar height wording)
  const signedMeasure = result.measures.find((m) => m.id === "habets_asymmetry_signed");
  const absMeasure = result.measures.find((m) => m.id === "habets_asymmetry_abs");
  assert.match(signedMeasure.label, /^Ramus height asymmetry \(Co–Go, Habets-type index\)/);
  assert.match(absMeasure.label, /^Ramus height asymmetry \(Co–Go, Habets-type index\)/);
  assert.equal(signedMeasure.group, "Ramus height asymmetry (Co–Go, Habets-type index)");
  assert.equal(absMeasure.group, "Ramus height asymmetry (Co–Go, Habets-type index)");
  for (const m of result.measures) {
    assert.doesNotMatch(m.label, /condylar/i);
    assert.doesNotMatch(m.group, /condylar/i);
  }
});

test("PMI and Habets asymmetry are strictly invariant to calibration scale; uncalibrated mode reports px", () => {
  const calibrated = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: phantom.truth.landmarks,
    settings: { pixelsPerMm: 3.0 },
  });
  const uncalibrated = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: phantom.truth.landmarks,
    settings: { pixelsPerMm: 0 },
  });

  assert.equal(uncalibrated.summary.calibrated, false);
  assert.equal(uncalibrated.summary.unit, "px");
  assert.equal(uncalibrated.summary.right.mentalIndex, 12);
  assert.equal(uncalibrated.summary.left.mentalIndex, 9);
  assert.equal(uncalibrated.summary.right.below3mmRef, null);

  // Calibration-independent ratios must match identically
  assert.ok(Math.abs(calibrated.summary.right.pmi - uncalibrated.summary.right.pmi) < 1e-12);
  assert.ok(Math.abs(calibrated.summary.left.pmi - uncalibrated.summary.left.pmi) < 1e-12);
  assert.ok(
    Math.abs(
      calibrated.summary.bilateral.habetsSignedPct -
        uncalibrated.summary.bilateral.habetsSignedPct,
    ) < 1e-12,
  );
});

test("Habets asymmetry is exactly 0% for symmetric rami and strictly reverses sign on side swap", () => {
  const symmetricLandmarks = {
    R_CO: { x: 112, y: 78 },
    R_GO: { x: 132, y: 244 },
    R_MF: { x: 256, y: 274 },
    R_MC_IN: { x: 256, y: 314 },
    R_MC_OUT: { x: 256, y: 326 },
    L_CO: { x: 656, y: 78 },
    L_GO: { x: 636, y: 244 },
    L_MF: { x: 512, y: 274 },
    L_MC_IN: { x: 512, y: 314 },
    L_MC_OUT: { x: 512, y: 326 },
  };
  const sym = analyzeMandibleIndices({
    width: 768,
    height: 384,
    landmarks: symmetricLandmarks,
    settings: { pixelsPerMm: 3.0 },
  });
  assert.equal(sym.summary.bilateral.habetsSignedPct, 0);
  assert.equal(sym.summary.bilateral.habetsAbsPct, 0);
  assert.equal(sym.summary.bilateral.exceedsHabets3Pct, false);

  // Side-swap: mirror x -> width - x and swap R_* <-> L_* labels
  const W = 768;
  const orig = phantom.truth.landmarks;
  const swapped = {
    R_CO: { x: W - orig.L_CO.x, y: orig.L_CO.y },
    R_GO: { x: W - orig.L_GO.x, y: orig.L_GO.y },
    R_MF: { x: W - orig.L_MF.x, y: orig.L_MF.y },
    R_MC_IN: { x: W - orig.L_MC_IN.x, y: orig.L_MC_IN.y },
    R_MC_OUT: { x: W - orig.L_MC_OUT.x, y: orig.L_MC_OUT.y },
    L_CO: { x: W - orig.R_CO.x, y: orig.R_CO.y },
    L_GO: { x: W - orig.R_GO.x, y: orig.R_GO.y },
    L_MF: { x: W - orig.R_MF.x, y: orig.R_MF.y },
    L_MC_IN: { x: W - orig.R_MC_IN.x, y: orig.R_MC_IN.y },
    L_MC_OUT: { x: W - orig.R_MC_OUT.x, y: orig.R_MC_OUT.y },
  };

  const forward = analyzeMandibleIndices({ width: W, height: 384, landmarks: orig, settings: { pixelsPerMm: 3.0 } });
  const reversed = analyzeMandibleIndices({ width: W, height: 384, landmarks: swapped, settings: { pixelsPerMm: 3.0 } });

  assert.ok(
    Math.abs(forward.summary.bilateral.habetsSignedPct + reversed.summary.bilateral.habetsSignedPct) < 1e-12,
    "Swapping right and left sides must negate signed Habets asymmetry",
  );
  assert.ok(
    Math.abs(forward.summary.bilateral.habetsAbsPct - reversed.summary.bilateral.habetsAbsPct) < 1e-12,
    "Swapping right and left sides must preserve absolute Habets asymmetry",
  );
  assert.ok(Math.abs(forward.summary.right.mentalIndex - reversed.summary.left.mentalIndex) < 1e-12);
  assert.ok(Math.abs(forward.summary.left.mentalIndex - reversed.summary.right.mentalIndex) < 1e-12);
  assert.ok(Math.abs(forward.summary.right.pmi - reversed.summary.left.pmi) < 1e-12);
});

test("autoRefineCortex detects cortical band gradient extrema from perturbed manual guesses", () => {
  // Perturb MC_IN and MC_OUT by several pixels on both sides and verify gradient edge refinement recovers the cortex
  const perturbed = {
    ...phantom.truth.landmarks,
    R_MC_IN: { x: 256, y: 308 },
    R_MC_OUT: { x: 256, y: 332 },
    L_MC_IN: { x: 512, y: 311 },
    L_MC_OUT: { x: 512, y: 333 },
  };

  const manualOnly = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: perturbed,
    settings: { autoRefineCortex: false, pixelsPerMm: 3.0 },
  });
  // Unchecked preserves manual landmarks exactly
  assert.equal(manualOnly.landmarks.R_MC_IN.y, 308);
  assert.equal(manualOnly.landmarks.R_MC_OUT.y, 332);
  assert.ok(Math.abs(manualOnly.summary.right.mentalIndex - 8.0) < 1e-9);

  const refined = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: perturbed,
    settings: { autoRefineCortex: true, pixelsPerMm: 3.0 },
  });

  assert.equal(refined.refinement.R.applied, true);
  assert.equal(refined.refinement.L.applied, true);
  // Right bright cortical strip occupies integer rows y=314..326 (edges at ~313.5 and ~326.5 -> ~13 px = 4.33 mm)
  // Left bright cortical strip occupies integer rows y=317..326 (edges at ~316.5 and ~326.5 -> ~10 px = 3.33 mm)
  assert.ok(Math.abs(refined.landmarks.R_MC_IN.y - 313.5) <= 1.2, `Expected R_MC_IN near 313.5, got ${refined.landmarks.R_MC_IN.y}`);
  assert.ok(Math.abs(refined.landmarks.R_MC_OUT.y - 326.5) <= 1.2, `Expected R_MC_OUT near 326.5, got ${refined.landmarks.R_MC_OUT.y}`);
  assert.ok(Math.abs(refined.landmarks.L_MC_IN.y - 316.5) <= 1.2, `Expected L_MC_IN near 316.5, got ${refined.landmarks.L_MC_IN.y}`);
  assert.ok(Math.abs(refined.landmarks.L_MC_OUT.y - 326.5) <= 1.2, `Expected L_MC_OUT near 326.5, got ${refined.landmarks.L_MC_OUT.y}`);
  assert.ok(
    refined.summary.right.mentalIndex > refined.summary.left.mentalIndex + 0.5,
    "Refined Right cortex must remain thicker than Left cortex",
  );
});

test("sampleCorticalProfile & detectCorticalBand fail gracefully on flat uniform image", () => {
  const flat = new Float32Array(256 * 256).fill(100);
  const profile = sampleCorticalProfile(flat, 256, 256, {
    mf: { x: 80, y: 120 },
    mcIn: { x: 80, y: 160 },
    mcOut: { x: 80, y: 172 },
  });
  assert.ok(profile.samples.length > 40);
  const detection = detectCorticalBand(profile);
  assert.equal(detection.detected, false);
});

test("output serializers produce valid CSV, cortical profiles JSON, and provenance JSON", () => {
  const result = analyzeMandibleIndices({
    gray: decodedPhantom.gray,
    width: decodedPhantom.width,
    height: decodedPhantom.height,
    landmarks: phantom.truth.landmarks,
    settings: { autoRefineCortex: false, pixelsPerMm: 3.0, mciRight: "C1", mciLeft: "C3" },
  });

  const csv = buildMandibleMetricsCsv(result);
  assert.match(csv, /mi_right,.*Patient Right \(Image Left\).*,4,mm/);
  assert.match(csv, /mi_left,.*Patient Left \(Image Right\).*,3,mm/);
  assert.match(csv, /pmi_right,/);
  assert.match(csv, /habets_asymmetry_signed,.*Ramus height asymmetry \(Co–Go, Habets-type index\)/);
  assert.match(csv, /habets_asymmetry_abs,.*Ramus height asymmetry \(Co–Go, Habets-type index\)/);
  assert.match(csv, /mci_right,.*C1,class/);
  assert.match(csv, /mci_left,.*C3,class/);

  const profiles = buildCorticalProfilesPayload(result, { name: "synthetic-opg.png" });
  assert.equal(profiles.schema, "neurodesk-mandible-cortical-profiles-v1");
  assert.ok(profiles.profiles.R.samples.length > 40);
  assert.ok(profiles.profiles.L.samples.length > 40);

  const prov = buildMandibleProvenance(result, { name: "synthetic-opg.png", size: 264151, format: "png" });
  assert.equal(prov.app, "mandible-indices");
  assert.equal(prov.results.mci.R, "C1");
  assert.equal(prov.results.mci.L, "C3");
  assert.match(prov.panoramicMagnificationCaveat, /magnification/i);
  assert.match(prov.habetsPositioningCaveat, /6%/);
  assert.ok(prov.references.some((r) => /Taguchi/.test(r) && /2006/.test(r)));

  const { files } = buildOutputFiles(result, { name: "synthetic-opg.png" }, new Uint8Array([137, 80, 78, 71]));
  assert.equal(files.metrics.file.name, "synthetic-opg_mandible_indices.csv");
  assert.equal(files.profiles.file.name, "synthetic-opg_cortical_profiles.json");
  assert.equal(files.annotated.file.name, "synthetic-opg_annotated.png");
  assert.equal(files.provenance.file.name, "synthetic-opg_provenance.json");
});

test("clinical STS-2D-Tooth starter landmarks sit symmetrically on mandibular ramus and inferior cortex", () => {
  assert.equal(
    isVerifiedClinicalSts2dOpg(CLINICAL_STS2D_OPG.filename, CLINICAL_STS2D_OPG.sha256),
    true,
  );
  assert.equal(isVerifiedClinicalSts2dOpg("other.png", CLINICAL_STS2D_OPG.sha256), false);

  const lm = CLINICAL_STS2D_OPG.landmarks;
  assert.ok(lm.R_MC_OUT.y > lm.R_MC_IN.y && lm.R_MC_IN.y > lm.R_MF.y);
  assert.ok(lm.L_MC_OUT.y > lm.L_MC_IN.y && lm.L_MC_IN.y > lm.L_MF.y);

  const res = analyzeMandibleIndices({
    width: 640,
    height: 320,
    landmarks: lm,
    settings: { autoRefineCortex: false, pixelsPerMm: 0 },
  });
  assert.ok(res.summary.right.mentalIndexPx >= 8 && res.summary.right.mentalIndexPx <= 16);
  assert.ok(res.summary.left.mentalIndexPx >= 8 && res.summary.left.mentalIndexPx <= 16);
  assert.ok(res.summary.bilateral.habetsAbsPct < 3.0, `Habets=${res.summary.bilateral.habetsAbsPct}`);
});
