import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calibrationFromDicomMeta,
  generateRootResorptionPhantom,
  isCalibrated,
  sha256Hex,
} from '@neurodesk/dental-core';
import {
  createResorptionSession,
  isVerifiedRootResorptionPair,
  validateT1MmPerPx,
  VERIFIED_PHANTOM,
} from '../src/config.js';
import {
  buildRootResorptionCsv,
  buildRootResorptionReportJson,
  classifyMalmgrenGrade,
  computeRootResorption,
} from '../src/core/rootResorption.js';

test('Root Resorption cancels +12% T2 magnification (Linge & Linge 1983) and applies strict published Malmgren thresholds', async () => {
  const phantom = generateRootResorptionPhantom();
  const sha1 = await sha256Hex(phantom.t1PngBytes);
  const sha2 = await sha256Hex(phantom.t2PngBytes);
  assert.equal(sha1, VERIFIED_PHANTOM.t1Sha256);
  assert.equal(sha2, VERIFIED_PHANTOM.t2Sha256);
  assert.equal(
    isVerifiedRootResorptionPair(
      { name: phantom.t1Filename, sha256: sha1 },
      { name: phantom.t2Filename, sha256: sha2 },
    ),
    true,
  );
  assert.equal(
    isVerifiedRootResorptionPair(
      { name: 'user-t1.png', sha256: sha1 },
      { name: phantom.t2Filename, sha256: sha2 },
    ),
    false,
  );

  const res = computeRootResorption(phantom.t1Landmarks, phantom.t2Landmarks, {
    t1MmPerPx: phantom.t1MmPerPx,
  });

  assert.equal(res.calibrated, true);
  assert.equal(res.measuredCount, 2);

  const t11 = res.teeth.find((t) => t.toothId === '11');
  const t21 = res.teeth.find((t) => t.toothId === '21');
  assert.ok(t11 && t21);

  assert.ok(Math.abs(t11.t2MagnificationRatio - 1.12) < 1e-3);
  assert.ok(Math.abs(t11.shorteningMm - 2.5) < 0.02, `tooth 11 shortening ${t11.shorteningMm} mm`);
  assert.ok(Math.abs(t11.shorteningPct - 16.67) < 0.05);
  assert.equal(t11.malmgren.grade, 3);

  // Tooth 21 (-1.20 mm): < 2 mm linear band without invented Grade 0/1 cut-offs
  assert.ok(Math.abs(t21.shorteningMm - 1.2) < 0.02, `tooth 21 shortening ${t21.shorteningMm} mm`);
  assert.ok(Math.abs(t21.shorteningPct - 8.0) < 0.05);
  assert.equal(t21.malmgren.grade, null);
  assert.equal(t21.malmgren.gradeBand, '0-2');

  // 0.20 mm shortening must NOT be invented as "Grade 1 irregular contour"
  const subMm = classifyMalmgrenGrade(0.2, 1.33);
  assert.equal(subMm.grade, null);
  assert.equal(subMm.gradeBand, '0-2');
  assert.equal(subMm.requiresContourReview, true);

  // Verify shared DICOM calibration tagged union extracts mmPerPixel accurately
  const dicomCal = calibrationFromDicomMeta({ pixelSpacing: [0.2, 0.2] });
  assert.equal(isCalibrated(dicomCal), true);
  assert.equal(dicomCal.mmPerPixel, 0.2);

  const json = JSON.parse(buildRootResorptionReportJson(res));
  assert.equal(json.summary.worstMalmgrenGrade, 3);
  const csv = buildRootResorptionCsv(res);
  assert.match(csv, /^11,1\.12,/m);
});

test('Uncalibrated mode withholds mm and Grade 3 while preserving exact % and Grade 4; warns on apparent lengthening', () => {
  const phantom = generateRootResorptionPhantom();
  const uncal = computeRootResorption(phantom.t1Landmarks, phantom.t2Landmarks, { t1MmPerPx: null });
  assert.equal(uncal.calibrated, false);
  const t11 = uncal.teeth.find((t) => t.toothId === '11');
  assert.equal(t11.shorteningMm, null);
  assert.equal(t11.malmgren.grade, null);
  assert.ok(Math.abs(t11.shorteningPct - 16.67) < 0.05);

  // > 1/3 shortening (40%) is scale-invariant Grade 4 even when uncalibrated
  const extreme = computeRootResorption(
    { '11': { incisal: { x: 0, y: 100 }, cej: { x: 0, y: 0 }, apex: { x: 0, y: -150 } } },
    { '11': { incisal: { x: 0, y: 120 }, cej: { x: 0, y: 0 }, apex: { x: 0, y: -108 } } },
    { t1MmPerPx: null },
  );
  assert.equal(extreme.teeth[0].shorteningPct, 40);
  assert.equal(extreme.teeth[0].malmgren.grade, 4);

  // Apparent lengthening (-6.67%) emits warning and no invented grade
  const lengthen = computeRootResorption(
    { '11': { incisal: { x: 0, y: 100 }, cej: { x: 0, y: 0 }, apex: { x: 0, y: -150 } } },
    { '11': { incisal: { x: 0, y: 100 }, cej: { x: 0, y: 0 }, apex: { x: 0, y: -160 } } },
    { t1MmPerPx: 0.1 },
  );
  assert.ok(lengthen.teeth[0].shorteningPct < -6);
  assert.equal(lengthen.teeth[0].malmgren.grade, null);
  assert.ok(lengthen.warnings.some((w) => /lengthening/i.test(w)));

  // Unplaced landmarks produce 0 measured teeth
  const empty = computeRootResorption({}, {}, { t1MmPerPx: null });
  assert.equal(empty.measuredCount, 0);
  assert.equal(empty.summary.maxShorteningPct, null);

  assert.throws(() => validateT1MmPerPx(-0.1), /t1MmPerPx/);
  assert.throws(() => validateT1MmPerPx(10), /t1MmPerPx/);
});

test('Root Resorption session clears stale results on landmark edit, clear, scale edit, and invalid mm/px errors', () => {
  let clearedCount = 0;
  const reportedErrors = [];
  const session = createResorptionSession({
    onClearResults: () => {
      clearedCount++;
    },
  });

  const phantom = generateRootResorptionPhantom();
  session.t1Landmarks = structuredClone(phantom.t1Landmarks);
  session.t2Landmarks = structuredClone(phantom.t2Landmarks);

  // Valid run succeeds and populates lastRun
  const validRes = session.executeValidatedRun({
    hasInputs: true,
    rawScale: '0.1',
    beginProgress: () => {},
    onError: (e) => reportedErrors.push(e.message),
    run: (scale) => {
      const result = computeRootResorption(session.t1Landmarks, session.t2Landmarks, { t1MmPerPx: scale });
      session.lastRun = { result };
      return result;
    },
  });
  assert.equal(validRes.measuredCount, 2);
  assert.ok(session.lastRun);
  assert.equal(reportedErrors.length, 0);

  // Moving a landmark immediately clears stale results
  const beforePlaceClear = clearedCount;
  session.placePoint('t2', '11', 'apex', { x: 100, y: 200 });
  assert.equal(session.lastRun, null);
  assert.equal(clearedCount, beforePlaceClear + 1);

  // Clearing landmarks clears stale results
  session.lastRun = { result: validRes };
  session.clearLandmarks();
  assert.equal(session.lastRun, null);
  assert.deepEqual(session.t1Landmarks, {});
  assert.deepEqual(session.t2Landmarks, {});

  // Editing scale clears stale results
  session.lastRun = { result: validRes };
  session.handleScaleChange();
  assert.equal(session.lastRun, null);

  // Invalid mm/px clears stale results AND delivers validation error to onError
  session.lastRun = { result: validRes };
  assert.throws(
    () =>
      session.executeValidatedRun({
        hasInputs: true,
        rawScale: '10',
        beginProgress: () => {},
        onError: (e) => reportedErrors.push(e.message),
        run: () => {
          throw new Error('should not execute compute');
        },
      }),
    /t1MmPerPx must be between/,
  );
  assert.equal(session.lastRun, null);
  assert.equal(reportedErrors.length, 1);
  assert.match(reportedErrors[0], /t1MmPerPx must be between 0\.005 and 2 mm\/px/);
});
