import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as samsrf from '../src/node.js';
import {
  BILATERAL_X_SHIFTS,
  combineLabels,
  combineMeshes,
  combinePreprocessed,
  combineScalars,
  hemisphereStem,
  nvertLhFromFaces,
  pairHemisphereRuns,
  splitMaps,
} from '../src/bilateral.js';
import { giftiRun, matFile } from './fixtures.js';

function syntheticBarsMat(side = 4, volumes = 20) {
  const movie = new Array(side * side * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (side + 1);
    for (let y = 0; y < side; y += 1) {
      if (bar < side) movie[y + side * (bar + side * t)] = 1;
    }
  }
  return matFile({ ApFrm: { dims: [side, side, volumes], data: movie } });
}

test('combineMeshes applies SamSrf x-shifts, offsets RH faces by nvertLh, and nvertLhFromFaces recovers unequal splits', () => {
  // Unequal vertex counts: LH = 4 vertices, RH = 3 vertices.
  const lh = {
    vertices: Float32Array.from([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]),
    faces: Uint32Array.from([0, 1, 2, 0, 2, 3, 1, 2, 3]),
  };
  const rh = {
    vertices: Float32Array.from([1, 2, 3, 11, 2, 3, 1, 12, 3]),
    faces: Uint32Array.from([0, 1, 2]),
  };
  const inflated = combineMeshes(lh, rh, 'inflated');
  assert.equal(inflated.nvertLh, 4);
  assert.equal(inflated.nvertRh, 3);
  assert.equal(inflated.vertexCount, 7);
  // LH shifted -50, RH shifted +50.
  assert.equal(inflated.vertices[0], -BILATERAL_X_SHIFTS.inflated);
  assert.equal(inflated.vertices[4 * 3], 1 + BILATERAL_X_SHIFTS.inflated);
  // RH triangle indices offset by +4.
  assert.deepEqual([...inflated.faces.subarray(9)], [4, 5, 6]);
  // No cross-hemisphere triangles; nvertLhFromFaces recovers exact unequal split 4.
  assert.equal(nvertLhFromFaces(inflated.faces, inflated.vertexCount), 4);

  // White stays unshifted.
  const white = combineMeshes(lh, rh, 'white');
  assert.equal(white.vertices[0], 0);
  assert.equal(white.vertices[4 * 3], 1);

  // A mesh with a bridging triangle between halves returns null.
  const bridged = Uint32Array.from([...inflated.faces, 0, 4, 5]);
  assert.equal(nvertLhFromFaces(bridged, inflated.vertexCount), null);
});

test('combineScalars, combineLabels, and pairHemisphereRuns validate counts and names strictly', () => {
  const curv = combineScalars(Float32Array.of(0.1, -0.2, 0.3), Float32Array.of(-0.4, 0.5), { expectedLh: 3, expectedRh: 2 });
  assert.deepEqual([...curv].map((v) => Number(v.toFixed(1))), [0.1, -0.2, 0.3, -0.4, 0.5]);
  assert.throws(() => combineScalars(Float32Array.of(0.1), Float32Array.of(0.2), { expectedLh: 3, expectedRh: 1 }), /expected 3/);

  const roi = combineLabels(Uint32Array.of(3, 1), Uint32Array.of(0, 2), 4, 3);
  assert.deepEqual([...roi], [1, 3, 4, 6]);
  assert.throws(() => combineLabels(Uint32Array.of(4), Uint32Array.of(0), 4, 3), /outside \[0, 3\]/);

  assert.equal(hemisphereStem('lh_uBars1.gii'), hemisphereStem('rh_uBars1.gii'));
  assert.equal(hemisphereStem('sub-01_hemi-L_bold.func.gii'), hemisphereStem('sub-01_hemi-R_bold.func.gii'));
  assert.equal(hemisphereStem('sub-01_lh_bars1.gii'), hemisphereStem('sub-01_rh_bars1.gii'));
  assert.equal(hemisphereStem('X001.lh.bars1.gii'), hemisphereStem('X001.rh.bars1.gii'));
  const paired = pairHemisphereRuns(['lh_run2.gii', 'lh_run1.gii'], ['rh_run1.gii', 'rh_run2.gii']);
  assert.deepEqual(paired.lh, ['lh_run1.gii', 'lh_run2.gii']);
  assert.deepEqual(paired.rh, ['rh_run1.gii', 'rh_run2.gii']);
  assert.throws(() => pairHemisphereRuns(['lh_run1.gii'], ['rh_other.gii']), /differ beyond hemisphere/);
  assert.throws(() => pairHemisphereRuns(['lh_run1.gii', 'lh_run2.gii'], ['rh_run1.gii']), /2 lh files and 1 rh file/);

  // nvertLhFromFaces rejects trailing unused vertices and 3-component meshes.
  assert.equal(nvertLhFromFaces(Uint32Array.of(0, 1, 2, 1, 2, 3), 5), null);
  assert.equal(nvertLhFromFaces(Uint32Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8), 9), null);
});

test('a combined bilateral prf/rc job produces byte-identical lh and rh GIfTIs to separate hemisphere jobs', () => {
  const apMat = syntheticBarsMat(4, 20);
  const ap = samsrf.readApertures(apMat, 'mat');
  let apBytes;
  let lhRun;
  let rhRun;
  try {
    apBytes = ap.serialize();
    const xy = ap.scaledXy(1);
    const kernel = samsrf.hrf.spmCanonical(1);
    const synth = (params, seed) => {
      const rfp = samsrf.prfProfile('@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)', params, xy);
      const raw = samsrf.predictTimecourse(rfp, ap);
      const conv = samsrf.hrf.convolve(raw, kernel, 1);
      return Array.from(conv, (v, t) => 2 * v + 1 + 0.03 * Math.sin(t * 1.7 + seed));
    };
    // Unequal vertex counts: LH has 3 vertices (ROI = [0, 2]), RH has 2 vertices (ROI = [1]).
    lhRun = giftiRun([synth([0.25, 0.1, 0.35], 1), Array(20).fill(0), synth([-0.15, 0.25, 0.4], 2)]);
    rhRun = giftiRun([Array(20).fill(0), synth([-0.3, -0.2, 0.3], 3)]);
  } finally {
    ap.free();
  }

  const prepSide = (runBytes, roi) => {
    const run = samsrf.readGiftiRun(runBytes);
    const acc = new samsrf.RunAccumulator(run.vertices, roi, { normalise: 'zscore', combine: 'average' });
    try {
      acc.pushRun(run);
      const out = acc.finish();
      return { ...out, totalVertices: run.vertices, kept: roi, runs: 1 };
    } finally {
      acc.free();
      run.free();
    }
  };

  const lhPrep = prepSide(lhRun, Uint32Array.of(0, 2));
  const rhPrep = prepSide(rhRun, Uint32Array.of(1));
  const biPrep = combinePreprocessed(lhPrep, rhPrep);
  assert.equal(biPrep.totalVertices, 5);
  assert.equal(biPrep.nvertLh, 3);
  assert.deepEqual([...biPrep.kept], [0, 2, 4]);

  const model = { Name: 'BiCheck', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'aps' };
  const runSpec = (prep) => {
    const job = samsrf.createJob({
      kind: 'rc',
      model: JSON.stringify(model),
      apertures: apBytes,
      data: { volumes: prep.volumes, vertices: prep.kept, courses: prep.data, arithmeticReference: prep.arithmeticReference },
      roi: prep.kept,
      totalVertices: prep.totalVertices,
    });
    try {
      return samsrf.runJob(job, Math.min(2, prep.kept.length));
    } finally {
      job.free();
    }
  };

  const lhSolo = runSpec(lhPrep);
  const rhSolo = runSpec(rhPrep);
  const biMerged = runSpec(biPrep);
  const split = splitMaps(biMerged.maps, biPrep.nvertLh);

  const lhSoloGiis = samsrf.exportGiis(lhSolo.maps, 'lh_BiCheck_Rcp');
  const rhSoloGiis = samsrf.exportGiis(rhSolo.maps, 'rh_BiCheck_Rcp');
  const lhSplitGiis = samsrf.exportGiis(split.lh, 'lh_BiCheck_Rcp');
  const rhSplitGiis = samsrf.exportGiis(split.rh, 'rh_BiCheck_Rcp');

  assert.equal(lhSplitGiis.length, lhSoloGiis.length);
  for (let i = 0; i < lhSoloGiis.length; i += 1) {
    assert.equal(lhSplitGiis[i].name, lhSoloGiis[i].name);
    assert.deepEqual(lhSplitGiis[i].bytes, lhSoloGiis[i].bytes, `lh ${lhSoloGiis[i].name}`);
    assert.equal(rhSplitGiis[i].name, rhSoloGiis[i].name);
    assert.deepEqual(rhSplitGiis[i].bytes, rhSoloGiis[i].bytes, `rh ${rhSoloGiis[i].name}`);
  }

  // Inspector comparison rejects bilateral results with mismatched LH/RH vertex splits.
  const inspA = samsrf.createInspector(null, biMerged, { analysis: 'rc', hemisphere: 'bi', nvertLh: 3 });
  const inspB = samsrf.createInspector(null, biMerged, { analysis: 'rc', hemisphere: 'bi', nvertLh: 2 });
  try {
    assert.throws(() => inspA.compareWith(inspB, 'R^2'), /different LH\/RH vertex splits/);
  } finally {
    inspA.free();
    inspB.free();
  }
});
