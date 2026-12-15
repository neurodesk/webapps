import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as samsrf from '../src/node.js';

function syntheticApertures(side = 15) {
  // Sweeps with two bar widths (narrow 1-px and wide 3-px) so CSS Exponent is identifiable separately from Sigma.
  const frames = [];
  for (const halfWidth of [0, 1]) {
    const rev = halfWidth === 1;
    for (let pos = 0; pos < side; pos += 1) {
      const col = rev ? side - 1 - pos : pos;
      const indices = [];
      for (let c = Math.max(0, col - halfWidth); c <= Math.min(side - 1, col + halfWidth); c += 1) {
        for (let r = 0; r < side; r += 1) indices.push(c * side + r);
      }
      indices.sort((a, b) => a - b);
      frames.push(indices);
    }
    for (let b = 0; b < 3; b += 1) frames.push([]);
    for (let pos = 0; pos < side; pos += 1) {
      const row = rev ? side - 1 - pos : pos;
      const indices = [];
      for (let c = 0; c < side; c += 1) {
        for (let r = Math.max(0, row - halfWidth); r <= Math.min(side - 1, row + halfWidth); r += 1) indices.push(c * side + r);
      }
      indices.sort((a, b) => a - b);
      frames.push(indices);
    }
    for (let b = 0; b < 3; b += 1) frames.push([]);
  }
  const size = 8 + 5 * 4 + side * side * 16 + frames.reduce((sum, frame) => sum + 4 + frame.length * 12, 0);
  const view = new DataView(new ArrayBuffer(size));
  let offset = 0;
  for (const ch of 'SAMSRFAP') view.setUint8(offset++, ch.charCodeAt(0));
  for (const val of [1, side, side, frames.length, 0]) {
    view.setUint32(offset, val, true);
    offset += 4;
  }
  const half = (side - 1) / 2;
  for (let col = 0; col < side; col += 1) {
    for (let row = 0; row < side; row += 1) {
      view.setFloat64(offset, (col - half) / half, true);
      view.setFloat64(offset + 8, (half - row) / half, true);
      offset += 16;
    }
  }
  for (const frame of frames) {
    view.setUint32(offset, frame.length, true);
    offset += 4;
    for (const pixel of frame) {
      view.setUint32(offset, pixel, true);
      offset += 4;
    }
    for (let i = 0; i < frame.length; i += 1) {
      view.setFloat64(offset, 1, true);
      offset += 8;
    }
  }
  return new Uint8Array(view.buffer);
}

function synthCourse(apBytes, { scalingFactor = 10, tr = 1, params, exponent = null, hrfParams = null }) {
  const ap = samsrf.Apertures.deserialize(apBytes);
  try {
    const xy = ap.scaledXy(scalingFactor);
    const rfp = samsrf.prfProfile('prf_gaussian_rf', params, xy);
    let raw = Array.from(samsrf.predictTimecourse(rfp, ap));
    if (exponent !== null) raw = raw.map((v) => Math.max(0, v) ** exponent);
    const kernel = hrfParams ? samsrf.hrf.doublegamma(tr, hrfParams) : samsrf.hrf.spmCanonical(tr);
    const conv = Array.from(samsrf.hrf.convolve(Float64Array.from(raw), kernel, 1));
    return conv.map((v) => 2.5 * v + 0.5);
  } finally {
    ap.free();
  }
}

function baseModel(extra = {}) {
  return {
    Name: 'pRF_OptTest',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Scaling_Factor: 10,
    TR: 1,
    Hrf: 0,
    Aperture_File: 'synth',
    Param1: [-5, 0, 5],
    Param2: [-5, 0, 5],
    Param3: [1.5, 3.0],
    Fine_Fit_Threshold: 0.01,
    ...extra,
  };
}

function runOne(modelObj, apBytes, course) {
  const job = samsrf.createJob({
    kind: 'prf',
    model: JSON.stringify(modelObj),
    apertures: apBytes,
    data: { volumes: course.length, vertices: Uint32Array.of(0), courses: Float64Array.from(course) },
    totalVertices: 1,
  });
  try {
    const fineFit = job.fineFit;
    const partial = job.run(0, 1);
    const { maps } = job.merge([partial]);
    const out = {};
    maps.values.forEach((name, idx) => { out[name] = maps.data[idx]; });
    return { out, fineFit };
  } finally {
    job.free();
  }
}

test('WASM Hooke-Jeeves recovers CSS, concurrent HRF, and CSS+HRF with base or full steps', () => {
  const apBytes = syntheticApertures();
  const cssCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2], exponent: 0.45 });
  const cssBase = runOne(baseModel({ Compressive_Nonlinearity: true, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02] }), apBytes, cssCourse);
  assert.ok(cssBase.out['R^2'] > 0.995, `CSS HJ R^2=${cssBase.out['R^2']}`);
  assert.ok(Math.abs(cssBase.out.Exponent - 0.45) < 0.05, `Exponent=${cssBase.out.Exponent}`);
  assert.equal(cssBase.fineFit.algorithm, 'hooke-jeeves');
  assert.deepEqual(cssBase.fineFit.steps, [0.2, 0.2, 0.2, 0.1]);
  assert.equal(cssBase.fineFit.maxIterations, 32);
  assert.equal(cssBase.fineFit.maxShrinks, 6);

  const cssFull = runOne(baseModel({ Compressive_Nonlinearity: true, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.1] }), apBytes, cssCourse);
  assert.deepEqual(cssFull.fineFit.steps, [0.2, 0.2, 0.2, 0.1]);
  assert.equal(cssFull.out['R^2'], cssBase.out['R^2'], 'explicit default steps equal auto-expanded steps');

  const cssHrfCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2], exponent: 0.55, hrfParams: [7.2, 15.0, 1.3, 1.1, 4.5] });
  const cssHrf = runOne(baseModel({ Compressive_Nonlinearity: true, Hrf: 'Inf', Hooke_Jeeves_Steps: [0.02, 0.02, 0.02] }), apBytes, cssHrfCourse);
  assert.ok(cssHrf.out['R^2'] > 0.995, `CSS+HRF HJ R^2=${cssHrf.out['R^2']}`);
  assert.equal(cssHrf.fineFit.steps.length, 9);
  assert.equal(cssHrf.fineFit.maxIterations, 72);
  assert.equal(cssHrf.fineFit.maxShrinks, 6);
});

test('WASM BOBYQA and Bounded LM recover 8D Gaussian+HRF and expose fineFit provenance', () => {
  const apBytes = syntheticApertures();
  const hrfCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2], hrfParams: [7.5, 14.5, 1.4, 1.2, 4.0] });
  for (const optimizer of ['bobyqa', 'bounded-lm']) {
    const res = runOne(baseModel({ Hrf: 'Inf', Fine_Fit_Optimizer: optimizer }), apBytes, hrfCourse);
    assert.ok(res.out['R^2'] > 0.999, `${optimizer} R^2=${res.out['R^2']}`);
    assert.ok(Math.abs(res.out.x0 - 2.4) < 0.05, `${optimizer} x0=${res.out.x0}`);
    assert.ok(Math.abs(res.out.y0 - (-1.8)) < 0.05, `${optimizer} y0=${res.out.y0}`);
    assert.ok(Math.abs(res.out.Sigma - 2.2) < 0.05, `${optimizer} Sigma=${res.out.Sigma}`);
    assert.ok(Math.abs(res.out.RLat - 7.5) < 0.1, `${optimizer} RLat=${res.out.RLat}`);
    assert.equal(res.fineFit.algorithm, optimizer);
    assert.ok(Array.isArray(res.fineFit.bounds?.lower) && res.fineFit.bounds.lower.length === 8);
    assert.ok(Array.isArray(res.fineFit.bounds?.upper) && res.fineFit.bounds.upper.length === 8);

    const prov = samsrf.buildAnalysisProvenance({
      interface: 'cli',
      version: '0.0.1',
      core: samsrf.version(),
      analysis: 'prf',
      prefix: 'lh_pRF',
      model: baseModel({ Hrf: 'Inf', Fine_Fit_Optimizer: optimizer }),
      precision: 'double',
      exportConvention: 'samsrf-10.4',
      arithmeticReference: 'current',
      options: { hemisphere: 'lh', normalise: 'zscore', combine: 'average' },
      inputs: [],
      vertices: 1,
      analysedVertices: 1,
      maps: ['R^2'],
      mapFiles: {},
      outputs: [],
      lossless: { file: 'lh_pRF_lossless.bin', sha256: null },
      fineFit: res.fineFit,
    });
    assert.deepEqual(prov.fineFit, res.fineFit);
  }
});

test('WASM enforces Fine_Fit_Optimizer conflict and compatibility rules', () => {
  assert.throws(
    () => samsrf.parseModel('prf', JSON.stringify(baseModel({ Compressive_Nonlinearity: true, Css_Convention: 'samsrf', Fine_Fit_Optimizer: 'bobyqa' }))),
    /Css_Convention='samsrf'/,
  );
  assert.throws(
    () => samsrf.parseModel('prf', JSON.stringify(baseModel({ Compressive_Nonlinearity: true, Css_Convention: 'samsrf', Fine_Fit_Optimizer: 'bounded-lm' }))),
    /Css_Convention='samsrf'/,
  );
  assert.throws(
    () => samsrf.parseModel('prf', JSON.stringify(baseModel({ Fine_Fit_Optimizer: 'bobyqa', Hooke_Jeeves_Steps: [0.01, 0.01, 0.01] }))),
    /Hooke_Jeeves_Steps/,
  );
  assert.throws(
    () => samsrf.parseModel('prf', JSON.stringify(baseModel({ Compressive_Nonlinearity: true, Hrf: 'Inf', Hooke_Jeeves_Steps: [0.01, 0.01, 0.01, 0.1] }))),
    /expected 3 \(base\) or 9/,
  );
  assert.throws(
    () => samsrf.parseModel('rc', JSON.stringify({ Name: 'RC', Scaling_Factor: 10, TR: 1, Hrf: 0, Aperture_File: 'a', Fine_Fit_Optimizer: 'bobyqa' })),
    /not supported/,
  );
  assert.throws(
    () => samsrf.parseModel('cf', JSON.stringify({ Name: 'CF', SeedRoi: 's', Template: 't', Fine_Fit_Optimizer: 'bounded-lm' })),
    /not supported/,
  );
});

test('WASM regressions: HJ Only_Positive -1 seed folding on E>0, Bounded LM 1e-20 scale invariance, and hrf fit override', () => {
  const apBytes = syntheticApertures();

  // 1. Seeded CSS with Only_Positive: -1 and negative Sigma seed (-2.2) must fold before Hooke-Jeeves search.
  const cssCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2], exponent: 0.45 });
  const seededModel = baseModel({
    Only_Positive: [0, 0, -1],
    Compressive_Nonlinearity: true,
    Hooke_Jeeves_Steps: [0.02, 0.02, 0.02],
  });
  const seedJob = samsrf.createJob({
    kind: 'prf',
    model: JSON.stringify(seededModel),
    apertures: apBytes,
    data: { volumes: cssCourse.length, vertices: Uint32Array.of(0), courses: Float64Array.from(cssCourse) },
    seedFineFit: {
      values: ['R^2', 'x0', 'y0', 'Sigma'],
      vertices: 1,
      data: Float64Array.of(0.7, 2.4, -1.8, -2.2),
    },
    totalVertices: 1,
  });
  try {
    const { maps } = seedJob.merge([seedJob.run(0, 1)]);
    const row = (name) => maps.data[maps.values.indexOf(name)];
    assert.ok(row('R^2') > 0.995, `HJ negative Only_Positive=-1 seed R^2=${row('R^2')}`);
    assert.ok(Math.abs(row('Exponent') - 0.45) < 0.05, `HJ negative seed Exponent=${row('Exponent')}`);
    assert.ok(row('Sigma') > 0, `folded positive Sigma=${row('Sigma')}`);
  } finally {
    seedJob.free();
  }

  // Legacy E == 0 Hooke-Jeeves preserves MATLAB's un-folded seed behavior (no pre-fold before search).
  const legacyCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2] });
  const legacyJob = samsrf.createJob({
    kind: 'prf',
    model: JSON.stringify(baseModel({ Only_Positive: [0, 0, -1], Hooke_Jeeves_Steps: [0.02, 0.02, 0.02] })),
    apertures: apBytes,
    data: { volumes: legacyCourse.length, vertices: Uint32Array.of(0), courses: Float64Array.from(legacyCourse) },
    seedFineFit: {
      values: ['R^2', 'x0', 'y0', 'Sigma'],
      vertices: 1,
      data: Float64Array.of(0.7, 1.5, -1.0, -2.2),
    },
    totalVertices: 1,
  });
  try {
    assert.equal(legacyJob.fineFit.maxIterations, 15);
    assert.equal(legacyJob.fineFit.maxShrinks, 3);
    const { maps } = legacyJob.merge([legacyJob.run(0, 1)]);
    const row = (name) => maps.data[maps.values.indexOf(name)];
    assert.equal(row('x0'), 1.5, 'E==0 legacy HJ leaves x0 at seed when negative Sigma seed fails positivity');
    assert.equal(row('Sigma'), 2.2, 'output filter still folds Only_Positive=-1 sign');
  } finally {
    legacyJob.free();
  }

  // 2. Bounded LM must be invariant to 1e-20 course amplitude rescaling (Pearson R^2 scale invariance).
  const gaussCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2] });
  const mean = gaussCourse.reduce((s, v) => s + v, 0) / gaussCourse.length;
  const tinyCourse = gaussCourse.map((v) => (v - mean) * 1e-20);
  const tinyRes = runOne(baseModel({ Fine_Fit_Optimizer: 'bounded-lm' }), apBytes, tinyCourse);
  assert.ok(tinyRes.out['R^2'] > 0.999999, `1e-20 scaled Bounded LM R^2=${tinyRes.out['R^2']}`);
  assert.ok(Math.abs(tinyRes.out.x0 - 2.4) < 1e-3);
  assert.ok(Math.abs(tinyRes.out.Sigma - 2.2) < 1e-3);

  // Constant course still zeroes cleanly.
  const flatRes = runOne(baseModel({ Fine_Fit_Optimizer: 'bounded-lm' }), apBytes, new Array(gaussCourse.length).fill(5.0));
  assert.equal(flatRes.out['R^2'], 0);

  // 3. createJob with hrf: 'fit' override validates Hooke_Jeeves_Steps against the effective fitted HRF (8 steps)
  // and Inspect replays the fitted HRF exactly (not observed-only or canonical fallback).
  const hrfCourse = synthCourse(apBytes, { params: [2.4, -1.8, 2.2], hrfParams: [7.2, 15.0, 1.3, 1.1, 4.5] });
  const overrideSpec = {
    kind: 'prf',
    model: JSON.stringify(baseModel({ Hrf: 0, Hooke_Jeeves_Steps: [0.02, 0.02, 0.02, 0.5, 1.0, 0.25, 0.25, 0.5] })),
    apertures: apBytes,
    hrf: 'fit',
    data: { volumes: hrfCourse.length, vertices: Uint32Array.of(0), courses: Float64Array.from(hrfCourse) },
    totalVertices: 1,
  };
  const overrideJob = samsrf.createJob(overrideSpec);
  try {
    assert.equal(overrideJob.fineFit.steps.length, 8);
    const merged = overrideJob.merge([overrideJob.run(0, 1)]);
    const r2 = merged.maps.data[merged.maps.values.indexOf('R^2')];
    assert.ok(r2 > 0.99, `hrf='fit' override HJ R^2=${r2}`);
    const inspector = samsrf.createInspector(overrideSpec, merged, { analysis: 'prf', model: JSON.parse(overrideSpec.model) });
    try {
      const tc = inspector.timecourse(0);
      assert.equal(tc.parity, 'exact', `Inspect must replay fitted HRF override, got ${tc.parity} (${tc.note})`);
      assert.ok(Math.abs(tc.traceR2 - r2) < 1e-6, `traceR2=${tc.traceR2} vs savedR2=${r2}`);
    } finally {
      inspector.free();
    }
  } finally {
    overrideJob.free();
  }

  // 4. Coarse_Fit_Only with model Hrf: 1 and job hrf: 'fit' uses SPM canonical; Inspect must replay exact.
  const coarseOverrideSpec = {
    kind: 'prf',
    model: JSON.stringify(baseModel({ Hrf: 1, Coarse_Fit_Only: true })),
    apertures: apBytes,
    hrf: 'fit',
    data: { volumes: gaussCourse.length, vertices: Uint32Array.of(0), courses: Float64Array.from(gaussCourse) },
    totalVertices: 1,
  };
  const coarseOverrideJob = samsrf.createJob(coarseOverrideSpec);
  try {
    const merged = coarseOverrideJob.merge([coarseOverrideJob.run(0, 1)]);
    const r2 = merged.maps.data[merged.maps.values.indexOf('R^2')];
    assert.ok(r2 > 0.5, `coarse hrf='fit' override R^2=${r2}`);
    const inspector = samsrf.createInspector(coarseOverrideSpec, merged, { analysis: 'prf', model: JSON.parse(coarseOverrideSpec.model) });
    try {
      const tc = inspector.timecourse(0);
      assert.equal(tc.parity, 'exact', `Coarse_Fit_Only + hrf='fit' Inspect replay got ${tc.parity} (${tc.note})`);
      assert.ok(Math.abs(tc.traceR2 - r2) < 1e-6, `traceR2=${tc.traceR2} vs savedR2=${r2}`);
    } finally {
      inspector.free();
    }
  } finally {
    coarseOverrideJob.free();
  }
});
