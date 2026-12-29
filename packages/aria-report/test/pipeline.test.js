import assert from 'node:assert/strict';
import test from 'node:test';
import {
  annotateFindingLocations,
  buildAriaReport,
  composeGreedyMatrices,
  computeSlicePlaneAngleDeg,
  detectLongitudinalAriaE,
  detectSiderosisCandidates,
  extractMicrobleedFindings,
  extractSingleTimepointFlairFindings,
  formatGreedyMatrix,
  invertGreedyMatrix,
  matchLongitudinalMicrobleeds,
  parseGreedyMatrix,
  postprocessShivaCmb,
  preprocessShivaCmb,
  recomputeReviewedReport,
  pseudonymousCaseId,
  segmentMicrobleeds,
  SHIVA_CMB_DIMS,
} from '../src/index.js';

function makeSyntheticBrain({ dims = [40, 44, 36], affine } = {}) {
  const [nx, ny, nz] = dims;
  const aff = affine || [
    [1.5, 0, 0, -30],
    [0, 1.5, 0, -33],
    [0, 0, 2.0, -36],
    [0, 0, 0, 1],
  ];
  const n = nx * ny * nz;
  const data = new Float32Array(n);
  const mask = new Uint8Array(n);
  const cx = nx / 2;
  const cy = ny / 2;
  const cz = nz / 2;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const rx = (x - cx) / (nx * 0.38);
        const ry = (y - cy) / (ny * 0.38);
        const rz = (z - cz) / (nz * 0.38);
        const r2 = rx * rx + ry * ry + rz * rz;
        if (r2 <= 1) {
          const idx = x + nx * (y + ny * z);
          mask[idx] = 1;
          // Smooth tissue intensity around 1000
          data[idx] = 1000 + 80 * Math.sin(x * 0.25) * Math.cos(y * 0.25);
        }
      }
    }
  }
  return { volume: { data, dims, affine: aff }, mask };
}

function paintSphere(data, dims, center, radiusVox, fn) {
  const [nx, ny, nz] = dims;
  const [cx, cy, cz] = center;
  const r2 = radiusVox * radiusVox;
  for (let z = Math.max(0, Math.floor(cz - radiusVox)); z <= Math.min(nz - 1, Math.ceil(cz + radiusVox)); z++) {
    for (let y = Math.max(0, Math.floor(cy - radiusVox)); y <= Math.min(ny - 1, Math.ceil(cy + radiusVox)); y++) {
      for (let x = Math.max(0, Math.floor(cx - radiusVox)); x <= Math.min(nx - 1, Math.ceil(cx + radiusVox)); x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2;
        if (d2 <= r2) {
          const idx = x + nx * (y + ny * z);
          data[idx] = fn(data[idx], Math.sqrt(d2));
        }
      }
    }
  }
}

test('detectLongitudinalAriaE isolates new ARIA-E foci, ignores chronic WMH, and respects oblique/reflected affines', () => {
  // Reflected + oblique anisotropic affine
  const c = Math.cos(0.15);
  const s = Math.sin(0.15);
  const obliqueAffine = [
    [-1.5 * c, -1.5 * s, 0, 30],
    [1.5 * s, -1.5 * c, 0, 33],
    [0, 0, 2.0, -36],
    [0, 0, 0, 1],
  ];
  const { volume: bl, mask } = makeSyntheticBrain({ affine: obliqueAffine });
  const fuData = Float32Array.from(bl.data);
  const blWmh = new Uint8Array(bl.data.length);

  // Add chronic WMH in both baseline and follow-up
  paintSphere(bl.data, bl.dims, [14, 22, 18], 2.5, (v) => v + 900);
  paintSphere(fuData, bl.dims, [14, 22, 18], 2.5, (v) => v + 900);
  paintSphere(blWmh, bl.dims, [14, 22, 18], 2.5, () => 1);

  // Add 1 new ARIA-E focus only on follow-up (r=4 vox -> ~12 mm diameter)
  paintSphere(fuData, bl.dims, [26, 22, 18], 4.0, (v) => v + 1400);

  // Scale follow-up globally by 1.35x to test intensity landmark normalization
  for (let i = 0; i < fuData.length; i++) fuData[i] *= 1.35;

  const res = detectLongitudinalAriaE({
    followupVolume: { data: fuData, dims: bl.dims, affine: obliqueAffine },
    registeredBaselineData: bl.data,
    brainMask: mask,
    baselineWmhMask: blWmh,
  });

  assert.equal(res.sites.length, 1, `expected 1 new ARIA-E site, got ${res.sites.length}`);
  assert.equal(res.sites[0].longitudinalStatus, 'new');
  assert.ok(res.sites[0].maxDiameter3dMm >= 12 && res.sites[0].maxDiameter3dMm <= 26, `unexpected diameter ${res.sites[0].maxDiameter3dMm}`);
  assert.ok(res.sites[0].volumeMl > 0.2);

  // Unchanged pair -> 0 sites and comparable=true
  const unchanged = detectLongitudinalAriaE({
    followupVolume: bl,
    registeredBaselineData: bl.data,
    brainMask: mask,
  });
  assert.equal(unchanged.comparable, true);
  assert.equal(unchanged.sites.length, 0);

  // Zero-overlap baseline -> comparable=false (never silently graded None)
  const zeroOverlap = detectLongitudinalAriaE({
    followupVolume: bl,
    registeredBaselineData: new Float32Array(bl.data.length),
    brainMask: mask,
  });
  assert.equal(zeroOverlap.comparable, false);
  assert.ok(zeroOverlap.incomparableReason);
});

test('detectLongitudinalAriaE suppresses partial-FOV edges and thick-slice pitched resampling artifacts while detecting real new lesions', () => {
  // Thick-slice 0.9x0.9x3.2 mm FLAIR with sharp cortical/sulcal bands along Z and partial-FOV
  // cutoff cutting through inferior brain slices (z <= 5). On this fixture, the old detector
  // without FOV coverage masking and baseline-gradient attenuation flags false ARIA-E sites.
  const dims = [40, 40, 24];
  const [nx, ny, nz] = dims;
  const affine = [
    [0.9, 0, 0, -18],
    [0, 0.9, 0, -18],
    [0, 0, 3.2, -38],
    [0, 0, 0, 1],
  ];
  const { volume: fu, mask } = makeSyntheticBrain({ dims, affine });
  // Smooth baseline brain tissue (~280) with localized cortical/sulcal bands along Z.
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + nx * (y + ny * z);
        if (!mask[idx]) continue;
        fu.data[idx] = 280 + 35 * Math.sin(x * 0.35) + (z === 14 ? 70 : 0);
      }
    }
  }

  // Simulate baseline resliced across 10-degree pitched 3.2 mm slices: partial FOV on inferior
  // brain slices (z <= 5 inside the brain ellipsoid) + subtle Z blur on the sharp sulcal slice.
  const blData = new Float32Array(fu.data.length);
  const coverage = new Float32Array(fu.data.length);
  const slice = nx * ny;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + nx * (y + ny * z);
        if (z <= 4) {
          coverage[idx] = 0;
          blData[idx] = 0;
        } else if (z === 5) {
          // Partial trilinear FOV boundary inside the inferior brain
          coverage[idx] = 0.5;
          blData[idx] = fu.data[idx] * 0.5;
        } else {
          coverage[idx] = 1;
          const prev = fu.data[Math.max(0, z - 1) * slice + y * nx + x];
          const next = fu.data[Math.min(nz - 1, z + 1) * slice + y * nx + x];
          blData[idx] = 0.2 * prev + 0.6 * fu.data[idx] + 0.2 * next;
        }
      }
    }
  }

  // 10-degree pitch around X axis.
  const rad = (10 * Math.PI) / 180;
  const pitchedAffine = [
    [0.9, 0, 0, -18],
    [0, 0.9 * Math.cos(rad), -3.2 * Math.sin(rad), -18],
    [0, 0.9 * Math.sin(rad), 3.2 * Math.cos(rad), -38],
    [0, 0, 0, 1],
  ];
  const angle = computeSlicePlaneAngleDeg(affine, pitchedAffine);
  assert.ok(Math.abs(angle - 10) < 0.1, `expected ~10 deg slice angle, got ${angle}`);

  // Specificity: unchanged brain with partial FOV & thick-slice pitch -> 0 false ARIA-E sites.
  const pitched = detectLongitudinalAriaE({
    followupVolume: fu,
    registeredBaselineData: blData,
    baselineCoverageData: coverage,
    slicePlaneAngleDeg: angle,
    brainMask: mask,
  });
  assert.equal(pitched.comparable, true);
  assert.equal(pitched.sites.length, 0, `expected 0 false ARIA-E sites on pitched unchanged brain, got ${pitched.sites.length}`);

  // Report for 0 sites includes the detection-limit caveat in JSON and Markdown exports.
  const noneReport = buildAriaReport({
    caseId: 'aria-case-specificity',
    inputs: { hasFlair: true, hasBaselineFlair: true, flairComparisonRun: true },
    findings: { ariaE: pitched.sites },
  });
  assert.equal(noneReport.report.grades.ariaE.grade, 'none');
  assert.ok(noneReport.report.grades.ariaE.notes.some((n) => /miss/i.test(n)));
  assert.ok(/miss/i.test(noneReport.markdown));

  // Sensitivity: a realistic new 12 mm (+40%) parenchymal ARIA-E lesion on the SAME pitched
  // thick-slice volume MUST be detected.
  const fuWithLesion = Float32Array.from(fu.data);
  const cx = 24;
  const cy = 20;
  const cz = 11;
  const lesionVoxels = [];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + nx * (y + ny * z);
        if (!mask[idx]) continue;
        const rMm = Math.hypot((x - cx) * 0.9, (y - cy) * 0.9, (z - cz) * 3.2);
        if (rMm <= 6.0) {
          fuWithLesion[idx] += 280 * 0.4;
          lesionVoxels.push(idx);
        }
      }
    }
  }
  const detected = detectLongitudinalAriaE({
    followupVolume: { data: fuWithLesion, dims, affine },
    registeredBaselineData: blData,
    baselineCoverageData: coverage,
    slicePlaneAngleDeg: angle,
    brainMask: mask,
  });
  assert.equal(detected.comparable, true);
  assert.equal(detected.sites.length, 1, `expected 1 detected ARIA-E site, got ${detected.sites.length}`);
  const overlapCount = lesionVoxels.filter((idx) => detected.siteLabelMask[idx] > 0).length;
  assert.ok(
    overlapCount / lesionVoxels.length >= 0.4,
    `expected >=40% of synthetic 12 mm +40% lesion marked, got ${((100 * overlapCount) / lesionVoxels.length).toFixed(0)}%`,
  );
});

test('detectLongitudinalAriaE is invariant across axial, sagittal, and coronal storage orientations with axis swaps and flips', () => {
  const dims = [32, 32, 32];
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const baseAffine = [
    [1, 0, 0, -16],
    [0, 1, 0, -16],
    [0, 0, 1, -16],
    [0, 0, 0, 1],
  ];
  const bl = new Float32Array(n);
  const fu = new Float32Array(n);
  const mask = new Uint8Array(n);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + nx * (y + ny * z);
        if (Math.hypot(x - 16, y - 16, z - 16) < 13) {
          mask[idx] = 1;
          // Sharp anatomical step along superior-inferior (Z) and AP (Y), plus off-center right-hemisphere lesion.
          const val = 100 + (z > 16 ? 40 : 0) + (y > 16 ? 25 : 0);
          bl[idx] = val;
          fu[idx] = val + (Math.hypot(x - 21, y - 17, z - 17) < 3.6 ? 35 : 0);
        }
      }
    }
  }

  // Re-store the identical physical volume under axis permutations and flips, updating the RAS affine.
  const reorient = (perm, signs) => {
    const newDims = [dims[perm[0]], dims[perm[1]], dims[perm[2]]];
    const [dnx, dny, dnz] = newDims;
    const outBl = new Float32Array(n);
    const outFu = new Float32Array(n);
    const outMask = new Uint8Array(n);
    for (let dz = 0; dz < dnz; dz++) {
      for (let dy = 0; dy < dny; dy++) {
        for (let dx = 0; dx < dnx; dx++) {
          const dst = [dx, dy, dz];
          const src = [0, 0, 0];
          for (let a = 0; a < 3; a++) {
            src[perm[a]] = signs[a] > 0 ? dst[a] : dims[perm[a]] - 1 - dst[a];
          }
          const sIdx = src[0] + nx * (src[1] + ny * src[2]);
          const dIdx = dx + dnx * (dy + dny * dz);
          outBl[dIdx] = bl[sIdx];
          outFu[dIdx] = fu[sIdx];
          outMask[dIdx] = mask[sIdx];
        }
      }
    }
    const outAffine = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 1]];
    for (let r = 0; r < 3; r++) {
      let trans = baseAffine[r][3];
      for (let a = 0; a < 3; a++) {
        const srcAxis = perm[a];
        outAffine[r][a] = baseAffine[r][srcAxis] * signs[a];
        if (signs[a] < 0) trans += baseAffine[r][srcAxis] * (dims[srcAxis] - 1);
      }
      outAffine[r][3] = trans;
    }
    return { dims: newDims, affine: outAffine, bl: outBl, fu: outFu, mask: outMask };
  };

  const orientations = [
    { name: 'axial', perm: [0, 1, 2], signs: [1, 1, 1] },
    { name: 'sagittal-flipped', perm: [2, 1, 0], signs: [-1, 1, -1] },
    { name: 'coronal-flipped', perm: [0, 2, 1], signs: [-1, -1, 1] },
  ];

  const results = orientations.map(({ name, perm, signs }) => {
    const vol = reorient(perm, signs);
    const det = detectLongitudinalAriaE({
      followupVolume: { data: vol.fu, dims: vol.dims, affine: vol.affine },
      registeredBaselineData: vol.bl,
      brainMask: vol.mask,
    });
    return {
      name,
      siteCount: det.sites.length,
      volumes: det.sites.map((s) => s.volumeMl),
      laterality: det.sites.map((s) => (s.centroidMm[0] >= 0 ? 'Right' : 'Left')),
      centroids: det.sites.map((s) => s.centroidMm),
    };
  });

  const ref = results[0];
  assert.equal(ref.siteCount, 1, 'expected 1 detected site in reference axial orientation');
  assert.deepEqual(ref.laterality, ['Right']);
  for (const r of results.slice(1)) {
    assert.equal(r.siteCount, ref.siteCount, `${r.name} site count differed from axial`);
    assert.deepEqual(r.volumes, ref.volumes, `${r.name} volumes differed from axial`);
    assert.deepEqual(r.laterality, ref.laterality, `${r.name} laterality differed from axial`);
    assert.deepEqual(r.centroids, ref.centroids, `${r.name} RAS centroid differed from axial`);
  }
});

test('extractSingleTimepointFlairFindings tags regions as unconfirmed candidates', () => {
  const { volume } = makeSyntheticBrain();
  const mask = new Uint8Array(volume.data.length);
  paintSphere(mask, volume.dims, [20, 22, 18], 3.0, () => 1);
  const res = extractSingleTimepointFlairFindings(mask, volume.dims, volume.affine);
  assert.equal(res.sites.length, 1);
  assert.equal(res.sites[0].reviewStatus, 'candidate');
  assert.equal(res.sites[0].longitudinalStatus, 'undetermined');
});

test('SHIVA-CMB preprocess/postprocess round-trips shape and matches longitudinal microbleeds accurately', async () => {
  const { volume, mask } = makeSyntheticBrain({ dims: [32, 32, 24] });
  const prep = preprocessShivaCmb(volume, mask);
  assert.deepEqual(prep.shape, [1, ...SHIVA_CMB_DIMS, 1]);
  assert.equal(prep.tensor.length, SHIVA_CMB_DIMS[0] * SHIVA_CMB_DIMS[1] * SHIVA_CMB_DIMS[2]);

  // All tensor values in [0, 1]
  let maxVal = 0;
  for (let i = 0; i < prep.tensor.length; i++) {
    assert.ok(prep.tensor[i] >= 0 && prep.tensor[i] <= 1.0001);
    if (prep.tensor[i] > maxVal) maxVal = prep.tensor[i];
  }
  assert.ok(maxVal > 0.5 && maxVal <= 1.0001);

  // Mock fold runner echoing normalized intensity > 0.7
  const seg = await segmentMicrobleeds({
    volume,
    brainMask: mask,
    foldCount: 2,
    runFold: async (_fold, tensor) => Float32Array.from(tensor, (v) => (v > 0.7 ? 0.9 : 0.0)),
  });
  assert.equal(seg.probMap.length, volume.data.length);

  // Extract findings and verify longitudinal matching (1 persistent + 1 incident + 1 ambiguous + 1 macro)
  const blProb = new Float32Array(volume.data.length);
  const fuProb = new Float32Array(volume.data.length);
  paintSphere(blProb, volume.dims, [14, 16, 12], 1.5, () => 0.95);
  paintSphere(fuProb, volume.dims, [14, 16, 12], 1.5, () => 0.95); // persistent (0 mm shift)
  paintSphere(fuProb, volume.dims, [22, 16, 12], 1.5, () => 0.92); // incident (> 10 mm away)

  const blExt = extractMicrobleedFindings({ probMap: blProb, dims: volume.dims, affine: volume.affine, visit: 'baseline' });
  const fuExt = extractMicrobleedFindings({ probMap: fuProb, dims: volume.dims, affine: volume.affine, visit: 'followup' });
  assert.equal(blExt.findings.length, 1);
  assert.equal(fuExt.findings.length, 2);

  const matched = matchLongitudinalMicrobleeds({
    followupFindings: fuExt.findings,
    baselineFindings: blExt.findings,
  });
  const statuses = matched.map((f) => f.longitudinalStatus).sort();
  assert.deepEqual(statuses, ['incident', 'persistent']);

  // Baseline macrohemorrhage MUST NOT match a follow-up microhemorrhage
  const macroVsMicro = matchLongitudinalMicrobleeds({
    followupFindings: [{ id: 'H1', centroidMm: [10, 10, 10], possibleMacrohemorrhage: false }],
    baselineFindings: [{ id: 'B-H1', centroidMm: [10, 10, 10], possibleMacrohemorrhage: true }],
  });
  assert.equal(macroVsMicro[0].longitudinalStatus, 'incident');

  // Two follow-up detections within matchRadiusMm of one baseline focus -> 1 persistent + 1 ambiguous (not incident)
  const splitMatch = matchLongitudinalMicrobleeds({
    followupFindings: [
      { id: 'H1', centroidMm: [10, 10, 10], possibleMacrohemorrhage: false },
      { id: 'H2', centroidMm: [12, 10, 10], possibleMacrohemorrhage: false },
    ],
    baselineFindings: [{ id: 'B-H1', centroidMm: [10.5, 10, 10], possibleMacrohemorrhage: false }],
  });
  assert.deepEqual(splitMatch.map((f) => f.longitudinalStatus).sort(), ['ambiguous', 'persistent']);

  // Verify reverse-crop postprocess handles arbitrary synthetic probability tensor
  const zeroProb = postprocessShivaCmb(new Float32Array(prep.tensor.length), prep, volume);
  assert.equal(zeroProb.length, volume.data.length);
});

test('detectSiderosisCandidates finds new cortical ribbon in longitudinal mode and rejects persistent veins', () => {
  const { volume: bl, mask } = makeSyntheticBrain({ dims: [44, 44, 36] });
  const fuData = Float32Array.from(bl.data);
  const [nx, ny] = bl.dims;

  // Add a persistent cortical vein on BOTH baseline and follow-up (left side)
  for (let y = 16; y <= 28; y++) {
    for (let z = 17; z <= 19; z++) {
      const idx = 7 + nx * (y + ny * z);
      if (mask[idx]) {
        bl.data[idx] *= 0.2;
        fuData[idx] *= 0.2;
      }
    }
  }
  // Add a NEW focal cortical hypointensity ribbon ONLY on follow-up (right side, inside shell)
  for (let y = 15; y <= 29; y++) {
    for (let z = 17; z <= 19; z++) {
      for (let x = 34; x <= 37; x++) {
        const idx = x + nx * (y + ny * z);
        if (mask[idx]) fuData[idx] *= 0.2;
      }
    }
  }

  const res = detectSiderosisCandidates({
    followupVolume: { data: fuData, dims: bl.dims, affine: bl.affine },
    brainMask: mask,
    registeredBaselineData: bl.data,
  });
  assert.ok(res.candidates.length >= 1, 'should detect new cortical siderosis ribbon');
  for (const c of res.candidates) {
    assert.equal(c.reviewStatus, 'candidate');
    // Persistent vein on x=7 (negative RAS X) must be suppressed
    assert.ok(c.centroidIjk[0] > 25, `unexpected persistent-vein candidate at x=${c.centroidIjk[0]}`);
  }
});

test('Greedy matrix inversion, composition, MNI location lookup, and full report export round-trip', () => {
  const m1 = [
    [1, 0, 0, 5],
    [0, 1, 0, -3],
    [0, 0, 1, 2],
    [0, 0, 0, 1],
  ];
  const txt = formatGreedyMatrix(m1);
  const invTxt = invertGreedyMatrix(txt);
  const comp = parseGreedyMatrix(composeGreedyMatrices(txt, invTxt));
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      assert.ok(Math.abs(comp[r][c] - (r === c ? 1 : 0)) < 1e-6);
    }
  }

  // Tiny 10x10x10 mock MNI atlas
  const atlasDims = [10, 10, 10];
  const atlasAffine = [
    [1, 0, 0, -5],
    [0, 1, 0, -5],
    [0, 0, 1, -5],
    [0, 0, 0, 1],
  ];
  const lobesData = new Uint8Array(1000).fill(2); // Frontal
  const latData = new Uint8Array(1000).fill(1); // Right
  const annotated = annotateFindingLocations(
    [{ id: 'H1', centroidMm: [0, 0, 0] }],
    { nativeToMniMatrix: m1, atlasDims, atlasAffine, lobesData, latData },
  );
  assert.equal(annotated[0].location.hemisphere, 'Right');
  assert.ok(annotated[0].location.lobe.length > 0);

  // Full report build + reviewer edit recomputation
  const built = buildAriaReport({
    caseId: 'sub-test',
    inputs: { hasFlair: true, hasBaselineFlair: true, hasHemo: true, hasBaselineHemo: true, baselineMicrobleedCount: 1 },
    findings: {
      ariaE: [{ id: 'E1', maxDiameter3dMm: 35, axialLongMm: 32, volumeMl: 4.2, voxels: 500, reviewStatus: 'accepted', longitudinalStatus: 'new', source: 'longitudinal-flair', centroidMm: [10, -20, 15] }],
      ariaHMicrohemorrhages: [
        { id: 'H1', maxDiameter3dMm: 4.5, axialLongMm: 4.2, volumeMl: 0.04, voxels: 18, reviewStatus: 'accepted', longitudinalStatus: 'incident', source: 'shiva-cmb-v5', peakProbability: 0.99, possibleMacrohemorrhage: false, centroidMm: [12, -18, 14] },
      ],
      ariaHSiderosis: [
        { id: 'S1', maxDiameter3dMm: 14.0, axialLongMm: 13.0, volumeMl: 0.2, voxels: 40, reviewStatus: 'candidate', longitudinalStatus: 'incident', source: 'cortical-shell-longitudinal', elongation: 2.8, centroidMm: [25, -45, 10] },
      ],
    },
  });
  assert.equal(built.report.grades.ariaE.grade, 'mild');
  assert.equal(built.report.grades.ariaHMicrohemorrhages.grade, 'mild');
  assert.equal(built.report.grades.ariaHSiderosis.grade, 'not_assessed');
  assert.ok(built.findingsTsv.includes('ARIA-E\taccepted'));
  assert.ok(built.summaryTsv.includes('aria_e_grade\tMild'));
  assert.ok(built.markdown.includes('Research use only'));

  // Confirm siderosis S1 -> siderosis grade updates to Mild and assessment becomes complete
  built.report.findings.ariaHSiderosis[0].reviewStatus = 'confirmed';
  const recomputed = recomputeReviewedReport(built.report);
  assert.equal(recomputed.report.grades.ariaHSiderosis.grade, 'mild');
  assert.equal(recomputed.report.grades.overall.partial, false);

  // Pseudonymous case ID never leaks raw patient names and TSV neutralizes spreadsheet formulas
  const pseudo = pseudonymousCaseId('John_Doe_MRN12345.nii.gz');
  assert.match(pseudo, /^aria-case-[0-9a-f]{8}$/);
  assert.ok(!pseudo.includes('John'));
  const formulaReport = buildAriaReport({
    caseId: '=HYPERLINK("http://evil")',
    inputs: { hasFlair: false, hasHemo: false },
  });
  assert.ok(formulaReport.summaryTsv.includes("case_id\t'=HYPERLINK"));

  // Ticking comparability on a report whose automated comparison never ran MUST stay not_assessed (never None)
  const failedComp = buildAriaReport({
    caseId: 'aria-case-00000001',
    inputs: {
      hasFlair: true,
      hasBaselineFlair: true,
      hasHemo: true,
      hasBaselineHemo: true,
      flairComparisonRun: false,
      hemoMatchingRun: false,
    },
    review: { flairComparable: false, hemoComparable: false },
  });
  assert.equal(failedComp.report.grades.ariaE.grade, 'not_assessed');
  assert.equal(failedComp.report.grades.ariaHMicrohemorrhages.grade, 'not_assessed');
  failedComp.report.review.flairComparable = true;
  failedComp.report.review.hemoComparable = true;
  const afterTick = recomputeReviewedReport(failedComp.report);
  assert.equal(afterTick.report.grades.ariaE.grade, 'not_assessed');
  assert.equal(afterTick.report.grades.ariaHMicrohemorrhages.grade, 'not_assessed');
});
