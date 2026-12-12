import assert from 'node:assert/strict';
import test from 'node:test';
import { generateRootResorptionPhantom, sha256Hex } from '@neurodesk/dental-core';
import { isVerifiedRootResorptionPair, validateT1MmPerPx, VERIFIED_PHANTOM } from '../src/config.js';
import {
  buildRootResorptionCsv,
  buildRootResorptionReportJson,
  computeRootResorption,
} from '../src/core/rootResorption.js';

test('Root Resorption exactly cancels +12% T2 magnification (Linge & Linge 1983) and grades Malmgren 3 & 2', async () => {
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

  assert.ok(Math.abs(t21.shorteningMm - 1.2) < 0.02, `tooth 21 shortening ${t21.shorteningMm} mm`);
  assert.ok(Math.abs(t21.shorteningPct - 8.0) < 0.05);
  assert.equal(t21.malmgren.grade, 2);

  const json = JSON.parse(buildRootResorptionReportJson(res));
  assert.equal(json.summary.worstMalmgrenGrade, 3);
  const csv = buildRootResorptionCsv(res);
  assert.match(csv, /^11,1\.12,/m);
});

test('Uncalibrated mode withholds mm and Malmgren 0-3 while preserving exact scale-invariant % and Grade 4', () => {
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

  // Unplaced landmarks produce 0 measured teeth (never fabricated)
  const empty = computeRootResorption({}, {}, { t1MmPerPx: null });
  assert.equal(empty.measuredCount, 0);
  assert.equal(empty.summary.maxShorteningPct, null);

  assert.throws(() => validateT1MmPerPx(-0.1), /t1MmPerPx/);
  assert.throws(() => validateT1MmPerPx(10), /t1MmPerPx/);
});
