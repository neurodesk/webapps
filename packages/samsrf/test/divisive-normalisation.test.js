// Offline integration tests for Aqil, Knapen & Dumoulin (2021) divisive normalisation
// across the WASM API, forward-fit job, Inspect replay + 2D profile, and auto-seeding.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as samsrf from '../src/node.js';
import { matFile } from './fixtures.js';

function syntheticBars(height = 8, width = 8, volumes = 36) {
  const movie = new Array(height * width * volumes).fill(0);
  // Sweeping vertical and horizontal bars with interleaved blank frames (t % 9 === 8).
  for (let t = 0; t < volumes; t += 1) {
    const phase = t % 9;
    if (phase === 8) continue;
    const horizontal = t >= 18;
    const bar = phase % width;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const hit = horizontal ? Math.abs(y - bar) <= 1 : Math.abs(x - bar) <= 1;
        if (hit) movie[y + height * (x + width * t)] = 1;
      }
    }
  }
  return samsrf.readApertures(matFile({ ApFrm: { dims: [height, width, volumes], data: movie } }), 'mat');
}

function dnModel(extra = {}) {
  return {
    Name: 'pRF_DivNorm',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)',
    Divisive_Normalisation: true,
    Param_Names: ['x0', 'y0', 'Centre', 'Surround', 'Delta', 'NormConst'],
    Scaled_Param: [1, 1, 1, 1, 0, 0],
    Only_Positive: [0, 0, 1, 1, 0, 1],
    Scaling_Factor: 10,
    TR: 1,
    Hrf: 0,
    Aperture_File: 'aps_Bars',
    Polar_Search_Space: false,
    Param1: [-2.5, 2.5],
    Param2: [-2.5, 2.5],
    Param3: [1.5],
    Param4: [4.0],
    Param5: [0, 0.5],
    Param6: [20, 100],
    Fine_Fit_Threshold: 0.01,
    ...extra,
  };
}

describe('Divisive normalisation (Aqil et al. 2021)', () => {
  it('predictResponse matches literal (aE + b)/(cN + d) - b/d up to a/c and enforces guards', () => {
    const ap = syntheticBars();
    try {
      const xy = ap.scaledXy(10);
      const source = '@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)';
      const rfp = samsrf.prfProfile(source, [2.0, -1.5, 1.4, 3.8], xy);
      const pixels = ap.width * ap.height;
      const e = samsrf.predictTimecourse(rfp.subarray(0, pixels), ap);
      const n = samsrf.predictTimecourse(rfp.subarray(pixels, pixels * 2), ap);

      const a = 2.4;
      const b = 3.6;
      const c = 0.8;
      const d = 16.0;
      const delta = (b * c) / (a * d);
      const normConst = d / c;
      const resp = samsrf.predictResponse(source, [2.0, -1.5, 1.4, 3.8, delta, normConst], xy, ap, true);
      assert.ok(resp instanceof Float64Array);
      assert.equal(resp.length, ap.volumes);
      assert.equal(resp[8], 0, 'blank frame must yield exact zero');
      const scale = a / c;
      for (let t = 0; t < ap.volumes; t += 1) {
        const literal = (a * e[t] + b) / (c * n[t] + d) - b / d;
        assert.ok(Math.abs(scale * resp[t] - literal) <= 1e-11 * Math.max(1, Math.abs(literal)));
      }

      // Guard failures return null cleanly (NormConst <= 0, non-finite Delta/NormConst).
      assert.equal(samsrf.predictResponse(source, [2.0, -1.5, 1.4, 3.8, delta, 0], xy, ap, true), null);
      assert.equal(samsrf.predictResponse(source, [2.0, -1.5, 1.4, 3.8, delta, -5], xy, ap, true), null);
      assert.equal(samsrf.predictResponse(source, [2.0, -1.5, 1.4, 3.8, NaN, 20], xy, ap, true), null);
    } finally {
      ap.free();
    }
  });

  it('parseModel accepts valid DN models and enforces all five structural refusals', () => {
    const valid = samsrf.parseModel('prf', JSON.stringify(dnModel()));
    assert.equal(valid.divisiveNormalisation, true);
    assert.equal(valid.compressiveNonlinearity, false);

    const invalidCases = [
      { Compressive_Nonlinearity: true },
      { Aperture_Mean_Response: true },
      { Param_Names: ['Delta', 'NormConst'], Scaled_Param: [0, 0], Only_Positive: [0, 1], Param1: [0], Param2: [10] },
      { Scaled_Param: [1, 1, 1, 1, 1, 0] },
      { Scaled_Param: [1, 1, 1, 1, 0, 1] },
      { Only_Positive: [0, 0, 1, 1, -1, 1] },
      { Only_Positive: [0, 0, 1, 1, 0, 0] },
      { Only_Positive: [0, 0, 1, 1, 0, -1] },
    ];
    for (const patch of invalidCases) {
      assert.throws(() => samsrf.parseModel('prf', JSON.stringify(dnModel(patch))));
    }
  });

  it('runs DN fits and achieves exact Inspect time-course replay, 2D profile, coarse-only, single, and fitted HRF', () => {
    const ap = syntheticBars();
    try {
      const xy = ap.scaledXy(10);
      const source = '@(P,ApWidth)prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)';
      const spm = samsrf.hrf.spmCanonical(1);

      const synthCourse = (params, kernel = spm) => {
        const raw = samsrf.predictResponse(source, params, xy, ap, true);
        const conv = samsrf.hrf.convolve(raw, kernel, 1);
        return Float64Array.from(conv, (v) => 100 + 25 * v);
      };

      const v0 = synthCourse([2.1, -2.0, 1.5, 4.0, 0.4, 40]);
      const v1 = synthCourse([-2.2, 2.1, 1.6, 4.2, 0.0, 18]);
      const courses = new Float64Array(ap.volumes * 2);
      courses.set(v0, 0);
      courses.set(v1, ap.volumes);

      const baseData = {
        volumes: ap.volumes,
        vertices: Uint32Array.of(0, 1),
        courses,
        arithmeticReference: 'current',
      };
      const runFit = (modelObj, dataObj = baseData) => {
        const spec = {
          kind: 'prf',
          model: JSON.stringify(modelObj),
          apertures: ap.serialize(),
          data: dataObj,
          totalVertices: 2,
        };
        const job = samsrf.createJob(spec);
        try {
          const partial = job.run(0, 2);
          const merged = job.merge([partial]);
          return { spec, merged };
        } finally {
          job.free();
        }
      };

      // 1. Standard double-precision fine fit (Bounded LM) + Inspect replay & 2D profile.
      const model = dnModel({ Fine_Fit_Optimizer: 'bounded-lm' });
      const { spec, merged } = runFit(model);
      const r2Row = merged.maps.data.subarray(0, 2);
      assert.ok(r2Row[0] > 0.99 && r2Row[1] > 0.99, `expected near-1 R^2, got ${r2Row[0]}, ${r2Row[1]}`);

      const inspector = samsrf.createInspector(spec, merged, { model });
      try {
        assert.equal(inspector.rowUnit('NormConst'), 'percent-overlap');
        for (const v of [0, 1]) {
          const tc = inspector.timecourse(v);
          assert.equal(tc.parity, 'exact', `vertex ${v}: ${tc.note}`);
          assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-6);
          assert.ok(Math.abs(tc.exactR2 - tc.savedR2) < 1e-6);

          const prof = inspector.profile(v);
          assert.equal(prof.kind, '2d-prf');
          assert.equal(prof.side, 41);
          assert.equal(prof.grid.length, 41 * 41);
          assert.ok(prof.grid.every(Number.isFinite));
          assert.match(prof.note, /NormConst =/);
        }

        // Guard-failure vertex (NormConst = 0) reports unfitted cleanly.
        const mutated = structuredClone(merged);
        const ncRowIdx = mutated.maps.values.indexOf('NormConst');
        mutated.maps.data[ncRowIdx * 2] = 0;
        const badInspector = samsrf.createInspector(spec, mutated, { model });
        try {
          const badTc = badInspector.timecourse(0);
          assert.equal(badTc.parity, 'unfitted');
          assert.equal(badTc.predicted, null);
        } finally {
          badInspector.free();
        }
      } finally {
        inspector.free();
      }

      // 2. Coarse-only DN fit + Inspect replay.
      const coarseModel = dnModel({ Coarse_Fit_Only: true });
      const { spec: coarseSpec, merged: coarseMerged } = runFit(coarseModel);
      const coarseInspector = samsrf.createInspector(coarseSpec, coarseMerged, { model: coarseModel });
      try {
        const tc = coarseInspector.timecourse(0);
        assert.equal(tc.parity, 'exact', tc.note);
        assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-6);
      } finally {
        coarseInspector.free();
      }

      // 3. Single-precision DN fit + Inspect replay.
      const singleModel = dnModel({ Data_Precision: 'single', Fine_Fit_Optimizer: 'bobyqa' });
      const { spec: singleSpec, merged: singleMerged } = runFit(singleModel);
      const singleInspector = samsrf.createInspector(singleSpec, singleMerged, { model: singleModel });
      try {
        const tc = singleInspector.timecourse(0);
        assert.equal(tc.parity, 'single-precision', tc.note);
        assert.ok(tc.savedR2 > 0.98);
      } finally {
        singleInspector.free();
      }

      // 4. DN + concurrent fitted HRF (Hrf: 'Inf') + Inspect replay.
      const hrfModel = dnModel({ Hrf: 'Inf', Fine_Fit_Optimizer: 'bobyqa' });
      const hrfKernel = samsrf.hrf.doublegamma(1, [5.5, 15.0, 1.0, 1.0, 6.0]);
      const hrfCourses = new Float64Array(ap.volumes * 2);
      hrfCourses.set(synthCourse([2.1, -2.0, 1.5, 4.0, 0.4, 40], hrfKernel), 0);
      hrfCourses.set(synthCourse([-2.2, 2.1, 1.6, 4.2, 0.0, 18], hrfKernel), ap.volumes);
      const { spec: hrfSpec, merged: hrfMerged } = runFit(hrfModel, { ...baseData, courses: hrfCourses });
      const hrfInspector = samsrf.createInspector(hrfSpec, hrfMerged, { model: hrfModel });
      try {
        const tc = hrfInspector.timecourse(0);
        assert.equal(tc.parity, 'exact', tc.note);
        assert.ok(tc.savedR2 > 0.99);
      } finally {
        hrfInspector.free();
      }
    } finally {
      ap.free();
    }
  });

  it('autoSeedMapping and buildSeedMatrix seed DN from both Gaussian and DoG priors', async () => {
    const model = dnModel();
    const fromGaussian = samsrf.autoSeedMapping(model, ['R^2', 'x0', 'y0', 'Sigma', 'Beta']);
    assert.deepEqual(fromGaussian.x0, { mode: 'source', source: 'x0', scale: 1 });
    assert.deepEqual(fromGaussian.y0, { mode: 'source', source: 'y0', scale: 1 });
    assert.deepEqual(fromGaussian.Centre, { mode: 'source', source: 'Sigma', scale: 1 });
    assert.deepEqual(fromGaussian.Surround, { mode: 'source', source: 'Sigma', scale: 2 });
    assert.deepEqual(fromGaussian.Delta, { mode: 'constant', value: 0.25 });
    assert.deepEqual(fromGaussian.NormConst, { mode: 'constant', value: 100 });

    const fromDog = samsrf.autoSeedMapping(model, ['R^2', 'x0', 'y0', 'Centre', 'Surround', 'Delta']);
    assert.deepEqual(fromDog.Centre, { mode: 'source', source: 'Centre', scale: 1 });
    assert.deepEqual(fromDog.Surround, { mode: 'source', source: 'Surround', scale: 1 });
    assert.deepEqual(fromDog.Delta, { mode: 'source', source: 'Delta', scale: 1 });
    assert.deepEqual(fromDog.NormConst, { mode: 'constant', value: 1000 });

    const prior = {
      vertices: 2,
      values: ['R^2', 'x0', 'y0', 'Sigma'],
      maps: new Map([
        ['R^2', Float64Array.of(0.85, 0.9)],
        ['x0', Float64Array.of(2.0, -2.0)],
        ['y0', Float64Array.of(-1.5, 1.5)],
        ['Sigma', Float64Array.of(1.2, 1.5)],
      ]),
    };
    const matrix = samsrf.buildSeedMatrix(model, prior, fromGaussian);
    assert.deepEqual(matrix.values, ['R^2', 'x0', 'y0', 'Centre', 'Surround', 'Delta', 'NormConst']);
    assert.equal(matrix.data[5 * 2], 0.25);
    assert.equal(matrix.data[6 * 2], 100);

    // Loose exported DN GIfTI maps preserve NormConst row naming for DN->DN seeding.
    const looseFiles = [
      { name: 'lh_pRF_DivNorm_r^2.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(0.9, 0.85)) },
      { name: 'lh_pRF_DivNorm_x0.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(2.0, -2.0)) },
      { name: 'lh_pRF_DivNorm_y0.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(-1.5, 1.5)) },
      { name: 'lh_pRF_DivNorm_centre.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(1.2, 1.4)) },
      { name: 'lh_pRF_DivNorm_surround.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(3.0, 3.6)) },
      { name: 'lh_pRF_DivNorm_delta.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(0.4, 0.2)) },
      { name: 'lh_pRF_DivNorm_normconst.gii', bytes: samsrf.writeGiftiMap(Float64Array.of(42.0, 75.0)) },
    ];
    const looseMapSet = await samsrf.readMapSet(looseFiles);
    assert.ok(looseMapSet.values.includes('NormConst'), `expected NormConst in ${looseMapSet.values}`);
    const dnToDn = samsrf.autoSeedMapping(model, looseMapSet.values);
    assert.deepEqual(dnToDn.NormConst, { mode: 'source', source: 'NormConst', scale: 1 });
  });
});
