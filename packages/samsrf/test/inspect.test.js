import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as samsrf from '../src/node.js';
import { createInspector, formatTimecourseCsv } from '../src/inspect.js';
import { matFile } from './fixtures.js';

function syntheticApertures(height = 4, width = 4, volumes = 32, negativeBlank = false) {
  const movie = new Array(height * width * volumes).fill(0);
  for (let t = 0; t < volumes; t += 1) {
    const bar = t % (width + 1);
    for (let y = 0; y < height; y += 1) {
      if (bar < width) movie[y + height * (bar + width * t)] = 1;
      else if (negativeBlank) for (let x = 0; x < width; x += 1) movie[y + height * (x + width * t)] = -0.2;
    }
  }
  const ap = samsrf.readApertures(matFile({ ApFrm: { dims: [height, width, volumes], data: movie } }), 'mat');
  try {
    return ap.serialize();
  } finally {
    ap.free();
  }
}

function syntheticCourse(aperturesBytes, params, { tr = 1, scalingFactor = 1, css = null, hrfKernel = null, downsample = 1, noise = 0.05, seed = 1 } = {}) {
  const ap = samsrf.Apertures.deserialize(aperturesBytes);
  try {
    const xy = ap.scaledXy(scalingFactor);
    const rfp = samsrf.prfProfile('@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)', params, xy);
    const raw = Float64Array.from(samsrf.predictTimecourse(rfp, ap));
    if (css !== null) for (let i = 0; i < raw.length; i += 1) raw[i] = raw[i] > 0 ? raw[i] ** css : 0;
    const kernel = hrfKernel ?? samsrf.hrf.spmCanonical(tr);
    const conv = samsrf.hrf.convolve(raw, kernel, downsample);
    return Float64Array.from(conv, (v, t) => 2.5 * v + 1.2 + noise * Math.sin(t * 1.7 + seed));
  } finally {
    ap.free();
  }
}

test('forward pRF replay matches stored R^2 across canonical, CSS, fitted HRF, downsampling, and lossless round-trip', () => {
  const apBytes = syntheticApertures(4, 4, 32);
  const hrfParams = [5.5, 15.5, 1.1, 1.1, 5.5];
  const fittedKernel = samsrf.hrf.doublegamma(1, hrfParams);
  const cases = [
    {
      name: 'canonical',
      model: {
        Name: 'Canon', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'ap',
        Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
        Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
        Param1: [-0.5, 0, 0.5], Param2: [-0.5, 0, 0.5], Param3: [0.25, 0.5], Fine_Fit_Threshold: 0,
      },
      course: syntheticCourse(apBytes, [0.25, -0.1, 0.4], { seed: 1 }),
    },
    {
      name: 'css-fitted-hrf-downsample',
      model: {
        Name: 'CssHrf', TR: 1, Scaling_Factor: 1, Hrf: 'Inf', Aperture_File: 'ap',
        Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
        Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
        Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.3, 0.5], Fine_Fit_Threshold: 0,
        Compressive_Nonlinearity: true, Css_Convention: 'nonnegative', Downsample_Predictions: 2,
      },
      course: syntheticCourse(apBytes, [0.2, 0, 0.35], { css: 0.5, hrfKernel: fittedKernel, downsample: 2, seed: 2 }),
    },
    {
      name: 'coarse-only',
      model: {
        Name: 'Coarse', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'ap',
        Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
        Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
        Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.3, 0.5], Coarse_Fit_Only: true,
      },
      course: syntheticCourse(apBytes, [0, 0, 0.3], { seed: 3 }),
    },
  ];

  for (const c of cases) {
    const volumes = c.course.length;
    const flat = Float64Array.from({ length: volumes }, (_, t) => Math.cos(t * 2.1));
    const courses = new Float64Array(volumes * 2);
    courses.set(c.course, 0);
    courses.set(flat, volumes);
    const spec = {
      kind: 'prf',
      model: JSON.stringify(c.model),
      apertures: apBytes,
      data: { volumes, vertices: Uint32Array.of(0, 1), courses, arithmeticReference: 'current' },
      noiseCeiling: Float64Array.of(0.95, 0.1),
      totalVertices: 3,
    };
    const job = samsrf.createJob(spec);
    let merged;
    try {
      merged = samsrf.runJob(job, 1);
    } finally {
      job.free();
    }
    const roundTripped = samsrf.readLossless(samsrf.writeLossless(merged, { precision: 'double' }));
    const inspector = createInspector(spec, roundTripped, { analysis: 'prf', model: c.model, hemisphere: 'lh' });
    try {
      assert.equal(inspector.rawR2Name, 'R^2', `${c.name}: selects raw R^2 even when nR^2 exists`);
      const peak = inspector.peakVertex();
      assert.equal(peak.vertex, 0, c.name);
      const tc = inspector.timecourse(0);
      assert.equal(tc.parity, 'exact', c.name);
      assert.ok(tc.predicted instanceof Float64Array, c.name);
      assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12, `${c.name}: traceR2=${tc.traceR2} savedR2=${tc.savedR2}`);
      if (tc.exactR2 !== null) {
        assert.ok(Math.abs(tc.exactR2 - tc.savedR2) < 1e-12, `${c.name}: exactR2=${tc.exactR2} savedR2=${tc.savedR2}`);
      }
      const csv = formatTimecourseCsv(tc);
      assert.match(csv, /^time_s,observed,predicted,residual\n/);
      const prof = inspector.profile(0);
      assert.equal(prof.kind, '2d-prf', c.name);
      assert.equal(prof.grid.length, prof.side * prof.side);
      // Outside-ROI vertex (vertex 2) reports cleanly without throwing.
      const outside = inspector.timecourse(2);
      assert.equal(outside.parity, 'outside-roi');
      assert.equal(outside.observed, null);
    } finally {
      inspector.free();
    }
  }
});

test('complex SamSrf-convention CSS reports observed only instead of a misleading real prediction', () => {
  const apBytes = syntheticApertures(2, 4, 16, true);
  const courses = new Float64Array(32);
  for (let t = 0; t < 16; t += 1) {
    courses[t] = Math.sin(t * 1.3) + (t % 5 === 1 ? 1 : 0);
    courses[16 + t] = Math.cos(t * 0.7) + (t % 5 === 3 ? 0.8 : 0);
  }
  const model = {
    Name: 'css', TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: 'ap',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.25, 0.5], Fine_Fit_Threshold: 0,
    Compressive_Nonlinearity: true, Css_Convention: 'samsrf',
  };
  const spec = {
    kind: 'prf',
    model: JSON.stringify(model),
    apertures: apBytes,
    data: { volumes: 16, vertices: Uint32Array.of(0, 1), courses, arithmeticReference: 'current' },
    totalVertices: 2,
  };
  const job = samsrf.createJob(spec);
  let merged;
  try {
    merged = samsrf.runJob(job, 1);
  } finally {
    job.free();
  }
  const inspector = createInspector(spec, merged, { analysis: 'prf', model, hemisphere: 'lh' });
  try {
    const tc = inspector.timecourse(0);
    assert.equal(tc.parity, 'complex-css');
    assert.equal(tc.predicted, null);
    assert.ok(tc.observed instanceof Float64Array);
  } finally {
    inspector.free();
  }
});

test('CF inspection matches pairwise R^2 (with and without global-signal correction) and builds seed profile', () => {
  const volumes = 24;
  const global = Float64Array.from({ length: volumes }, (_, t) => Math.sin(t * 0.4));
  const seed0 = Float64Array.from({ length: volumes }, (_, t) => Math.cos(t * 0.9));
  const seed1 = Float64Array.from({ length: volumes }, (_, t) => Math.sin(t * 1.5));
  const target = Float64Array.from({ length: volumes }, (_, t) => 0.8 * seed1[t] + 0.5 * global[t] + 0.05 * Math.cos(t * 2.3));
  const courses = new Float64Array(volumes * 3);
  courses.set(seed0, 0);
  courses.set(seed1, volumes);
  courses.set(target, 2 * volumes);

  const template = {
    values: ['R^2', 'x0', 'y0'],
    vertices: 3,
    data: Float64Array.of(1.0, 1.0, 0.0, 1.0, 2.5, 0, 0.5, -1.5, 0),
  };
  const area = Float64Array.of(1.0, 1.0, 1.0);
  for (const gsc of [false, true]) {
    const model = { Name: 'CF_Test', SeedRoi: 's', Template: 't', Fit_pRF: -1, Global_Signal_Correction: gsc };
    const spec = {
      kind: 'cf',
      model: JSON.stringify(model),
      data: { volumes, vertices: Uint32Array.of(0, 1, 2), courses, arithmeticReference: 'current' },
      roi: Uint32Array.of(2),
      globalSignal: global,
      seed: { vertices: Uint32Array.of(0, 1), template },
      area,
      totalVertices: 3,
    };
    const job = samsrf.createJob(spec);
    let merged;
    try {
      merged = samsrf.runJob(job, 1);
    } finally {
      job.free();
    }
    const inspector = createInspector(spec, merged, { analysis: 'cf', model, hemisphere: 'lh' });
    try {
      const params = inspector.parameters(2);
      assert.equal(params.seedVertex, 1, `gsc=${gsc}: Vx=2 -> seedVertex=1`);
      assert.equal(params.seedTemplate.x0, 2.5);
      const tc = inspector.timecourse(2);
      assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12, `gsc=${gsc}: traceR2=${tc.traceR2} savedR2=${tc.savedR2}`);
      const prof = inspector.profile(2);
      assert.equal(prof.kind, 'cf-seed-profile');
      assert.equal(prof.points.length, 2);
      assert.equal(prof.peakIndex, 1);
    } finally {
      inspector.free();
    }
  }
});

test('RC inspection reproduces raw R^2 and Beta within 1e-12 and supports scatter + cross-result comparison', () => {
  const apBytes = syntheticApertures(2, 2, 24);
  const c0 = syntheticCourse(apBytes, [-0.5, 0.5, 0.4], { noise: 0.02, seed: 4 });
  const c1 = syntheticCourse(apBytes, [0.5, -0.5, 0.4], { noise: 0.02, seed: 5 });
  const courses = new Float64Array(48);
  courses.set(c0, 0);
  courses.set(c1, 24);
  const model = { Name: 'RC', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'ap' };
  const spec = {
    kind: 'rc',
    model: JSON.stringify(model),
    apertures: apBytes,
    data: { volumes: 24, vertices: Uint32Array.of(0, 1), courses, arithmeticReference: 'current' },
    totalVertices: 2,
  };
  const job = samsrf.createJob(spec);
  let merged;
  try {
    merged = samsrf.runJob(job, 1);
  } finally {
    job.free();
  }
  const a = createInspector(spec, merged, { analysis: 'rc', model, hemisphere: 'lh' });
  const b = createInspector(null, merged, { analysis: 'rc', model, hemisphere: 'lh' });
  try {
    const tc = a.timecourse(0);
    assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12, `traceR2=${tc.traceR2} savedR2=${tc.savedR2}`);
    assert.ok(Math.abs(tc.recomputedBeta - tc.savedBeta) < 1e-12, `beta=${tc.recomputedBeta} saved=${tc.savedBeta}`);
    const sc = a.scatter('x0', 'y0', { r2Threshold: 0 });
    assert.equal(sc.count, 2);
    const cmp = a.compareWith(b, 'R^2', { r2Threshold: 0 });
    assert.equal(cmp.count, 2);
    assert.equal(cmp.mae, 0);
    assert.equal(b.hasTimeSeries, false);
    assert.equal(b.timecourse(0).parity, 'maps-only');
  } finally {
    a.free();
    b.free();
  }
});

test('Hrf=1 with Downsample_Predictions>1 and Coarse_Fit_Only+CSS replay accurately; wrong runs downgrade to mismatch', () => {
  const apBytes = syntheticApertures(4, 4, 32);
  // 1) Hrf: 1 (none/identity) with Downsample_Predictions: 2
  const noHrfModel = {
    Name: 'NoHrfDs', TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: 'ap',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.3, 0.5], Fine_Fit_Threshold: 0,
    Downsample_Predictions: 2,
  };
  const noHrfCourse = syntheticCourse(apBytes, [0.2, 0, 0.35], { hrfKernel: Float64Array.of(1), downsample: 2, noise: 0.01, seed: 7 });
  const spec1 = {
    kind: 'prf',
    model: JSON.stringify(noHrfModel),
    apertures: apBytes,
    data: { volumes: noHrfCourse.length, vertices: Uint32Array.of(0), courses: noHrfCourse, arithmeticReference: 'current' },
    totalVertices: 1,
  };
  const job1 = samsrf.createJob(spec1);
  let merged1;
  try { merged1 = samsrf.runJob(job1, 1); } finally { job1.free(); }
  const ins1 = createInspector(spec1, merged1, { analysis: 'prf', model: noHrfModel, hemisphere: 'lh' });
  try {
    const tc = ins1.timecourse(0);
    assert.equal(tc.parity, 'exact');
    assert.equal(tc.predicted.length, noHrfCourse.length);
    assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12);
    // Verify sample-by-sample residual is small (amplitude matches, not just correlation).
    const maxResidual = Math.max(...Array.from(tc.observed, (v, i) => Math.abs(v - tc.predicted[i])));
    assert.ok(maxResidual < 0.05, `maxResidual=${maxResidual}`);
  } finally { ins1.free(); }

  // 2) Wrong runs attached to valid maps must downgrade parity to 'mismatch', never 'exact'.
  const wrongCourses = Float64Array.from(noHrfCourse, (_, i) => Math.cos(i * 1.9));
  const wrongSpec = { ...spec1, data: { ...spec1.data, courses: wrongCourses } };
  const wrongIns = createInspector(wrongSpec, merged1, { analysis: 'prf', model: noHrfModel, hemisphere: 'lh' });
  try {
    const tc = wrongIns.timecourse(0);
    assert.equal(tc.parity, 'mismatch');
    assert.match(tc.note, /mismatch/i);
  } finally { wrongIns.free(); }

  // 3) Coarse_Fit_Only + Compressive_Nonlinearity (no Exponent row saved) must not show as 'unfitted'.
  const coarseCssModel = {
    Name: 'CoarseCss', TR: 1, Scaling_Factor: 1, Hrf: 0, Aperture_File: 'ap',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.3, 0.5],
    Coarse_Fit_Only: true, Compressive_Nonlinearity: true,
  };
  const coarseCourse = syntheticCourse(apBytes, [0, 0, 0.3], { noise: 0.01, seed: 8 });
  const spec2 = {
    kind: 'prf',
    model: JSON.stringify(coarseCssModel),
    apertures: apBytes,
    data: { volumes: coarseCourse.length, vertices: Uint32Array.of(0), courses: coarseCourse, arithmeticReference: 'current' },
    totalVertices: 1,
  };
  const job2 = samsrf.createJob(spec2);
  let merged2;
  try { merged2 = samsrf.runJob(job2, 1); } finally { job2.free(); }
  const ins2 = createInspector(spec2, merged2, { analysis: 'prf', model: coarseCssModel, hemisphere: 'lh' });
  try {
    const tc = ins2.timecourse(0);
    assert.equal(tc.parity, 'exact');
    assert.ok(tc.predicted instanceof Float64Array);
    assert.ok(Math.abs(tc.traceR2 - tc.savedR2) < 1e-12);
  } finally { ins2.free(); }

  // 4) SamSrf-convention CSS + fitted HRF uses AmpRat for post-fit prediction amplitude.
  const samsrfCssHrfModel = {
    Name: 'SamsrfCssHrf', TR: 1, Scaling_Factor: 1, Hrf: 'Inf', Aperture_File: 'ap',
    Prf_Function: '@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)',
    Param_Names: ['x0', 'y0', 'Sigma'], Scaled_Param: [1, 1, 1], Only_Positive: [0, 0, 1],
    Param1: [-0.5, 0, 0.5], Param2: [0], Param3: [0.3, 0.5], Fine_Fit_Threshold: 0,
    Compressive_Nonlinearity: true, Css_Convention: 'samsrf',
  };
  const cssCourse = syntheticCourse(apBytes, [0.2, 0, 0.35], { css: 0.5, noise: 0.01, seed: 9 });
  const spec3 = {
    kind: 'prf',
    model: JSON.stringify(samsrfCssHrfModel),
    apertures: apBytes,
    data: { volumes: cssCourse.length, vertices: Uint32Array.of(0), courses: cssCourse, arithmeticReference: 'current' },
    totalVertices: 1,
  };
  const job3 = samsrf.createJob(spec3);
  let merged3;
  try { merged3 = samsrf.runJob(job3, 1); } finally { job3.free(); }
  const ins3 = createInspector(spec3, merged3, { analysis: 'prf', model: samsrfCssHrfModel, hemisphere: 'lh' });
  try {
    const tc = ins3.timecourse(0);
    assert.equal(tc.parity, 'samsrf-css-hrf');
    assert.ok(tc.predicted instanceof Float64Array);
    const predRange = Math.max(...tc.predicted) - Math.min(...tc.predicted);
    assert.ok(predRange > 0.5, `predicted range should reflect BOLD amplitude, got ${predRange}`);
    assert.ok(Math.abs(tc.exactR2 - tc.savedR2) < 1e-10);
  } finally { ins3.free(); }
});

test('reordered loose GIfTI rows, supplied Polar/Ecc, missing R^2, circular Polar stats, unit checks, and CF CSV header', () => {
  // Alphabetical order (x0, y0, R^2) must NOT scramble Polar/Eccentricity derivation.
  const reordered = {
    maps: {
      values: ['x0', 'y0', 'R^2'],
      vertices: 2,
      data: Float64Array.of(3, 0, 4, -2, 0.9, 0.8),
    },
    raw: null, analysed: null, imaginary: null,
  };
  const ins = createInspector(null, reordered, { analysis: 'prf', hemisphere: 'lh' });
  try {
    const p0 = ins.parameters(0);
    assert.ok(Math.abs(p0.values.Eccentricity - 5) < 1e-6, `ecc=${p0.values.Eccentricity}`);
    assert.ok(Math.abs(p0.values.Polar - (Math.atan2(4, 3) * 180) / Math.PI) < 1e-4, `pol=${p0.values.Polar}`);
  } finally { ins.free(); }

  // Missing R^2 leaves rawR2Name null instead of misusing x0 as R^2.
  const noR2 = {
    maps: { values: ['x0', 'y0'], vertices: 2, data: Float64Array.of(-3, 2, 4, 0) },
    raw: null, analysed: null, imaginary: null,
  };
  const insNoR2 = createInspector(null, noR2, { analysis: 'prf', hemisphere: 'lh' });
  try {
    assert.equal(insNoR2.rawR2Name, null);
    assert.equal(insNoR2.scatter('x0', 'y0', { r2Threshold: 0.9 }).count, 2);
  } finally { insNoR2.free(); }

  // Circular Polar wrap-around (179° vs -179° -> 2° MAE, not 358°) and unit mismatch refusal.
  const polA = createInspector(null, {
    maps: { values: ['R^2', 'Polar', 'Fwhm'], vertices: 2, data: Float64Array.of(0.9, 0.9, 179, -179, 5, 6) },
    raw: null, analysed: null, imaginary: null,
  }, { analysis: 'cf', hemisphere: 'lh' });
  const polB = createInspector(null, {
    maps: { values: ['R^2', 'Polar', 'Fwhm'], vertices: 2, data: Float64Array.of(0.9, 0.9, -179, 179, 1, 2) },
    raw: null, analysed: null, imaginary: null,
  }, { analysis: 'rc', hemisphere: 'lh' });
  const polRh = createInspector(null, {
    maps: { values: ['R^2', 'Polar'], vertices: 2, data: Float64Array.of(0.9, 0.9, 10, 20) },
    raw: null, analysed: null, imaginary: null,
  }, { analysis: 'cf', hemisphere: 'rh' });
  try {
    const cmpPol = polA.compareWith(polB, 'Polar', { r2Threshold: 0.1 });
    assert.equal(cmpPol.circular, true);
    assert.ok(Math.abs(cmpPol.mae - 2) < 1e-9, `circular mae=${cmpPol.mae}`);
    assert.ok(Math.abs(cmpPol.rmse - 2) < 1e-9, `circular rmse=${cmpPol.rmse}`);
    assert.throws(() => polA.compareWith(polB, 'Fwhm'), /incompatible units/);
    assert.throws(() => polA.compareWith(polRh, 'Polar'), /opposite hemispheres/);
  } finally {
    polA.free();
    polB.free();
    polRh.free();
  }

  // CF CSV uses `volume`, not `time_s`.
  const cfCsv = formatTimecourseCsv({ analysis: 'cf', times: [0, 1], observed: [1, 2], predicted: [3, 4] });
  assert.match(cfCsv, /^volume,observed,seed_vx\n/);
});

test('inspector thresholds scatter and compareWith on nR^2 when present while keeping rawR2Name on R^2', () => {
  // Put R^2 before nR^2 to verify selection is independent of row insertion order.
  // v0: raw R^2=0.06 (<0.1), nR^2=0.25 (>0.1) -> included by nR^2 threshold
  // v1: raw R^2=0.50 (>0.1), nR^2=0.05 (<0.1) -> excluded by nR^2 threshold, still peak raw R^2
  // v2: raw R^2=0.30 (>0.1), nR^2=1.40 (>1)   -> preserved >1 nR^2 included
  const insNorm = createInspector(null, {
    maps: {
      values: ['R^2', 'nR^2', 'Noise Ceiling', 'x0', 'y0'],
      vertices: 3,
      data: Float64Array.of(
        0.06, 0.5, 0.3,
        0.25, 0.05, 1.4,
        0.24, 0.9, 0.21,
        1, 2, 3,
        4, 5, 6,
      ),
    },
    raw: null,
    analysed: Uint32Array.of(0, 1, 2),
    imaginary: null,
  }, { analysis: 'prf', hemisphere: 'lh' });

  // Second result has only R^2 (e.g. single-run or RC): compareWith resolves threshold row per result.
  const insRawOnly = createInspector(null, {
    maps: {
      values: ['R^2', 'x0', 'y0'],
      vertices: 3,
      data: Float64Array.of(
        0.4, 0.5, 0.05,
        1.5, 2.5, 3.5,
        4.5, 5.5, 6.5,
      ),
    },
    raw: null,
    analysed: Uint32Array.of(0, 1, 2),
    imaginary: null,
  }, { analysis: 'rc', hemisphere: 'lh' });

  try {
    assert.equal(insNorm.rawR2Name, 'R^2');
    assert.equal(insNorm.thresholdR2Name, 'nR^2');
    assert.equal(insNorm.peakVertex().vertex, 1, 'Peak R^2 uses raw R^2');

    const sc = insNorm.scatter('x0', 'y0', { r2Threshold: 0.1 });
    assert.deepEqual(sc.points.map((p) => p.vertex), [0, 2]);

    const r2Ceil = insNorm.scatter('Noise Ceiling', insNorm.rawR2Name, { r2Threshold: 0.1 });
    assert.deepEqual(r2Ceil.points.map((p) => p.vertex), [0, 2]);

    assert.equal(insRawOnly.rawR2Name, 'R^2');
    assert.equal(insRawOnly.thresholdR2Name, 'R^2');
    // v0 passes insNorm.nR^2 (0.25 > 0.1) AND insRawOnly.R^2 (0.4 > 0.1).
    // v1 fails insNorm.nR^2 (0.05); v2 fails insRawOnly.R^2 (0.05).
    const cmp = insNorm.compareWith(insRawOnly, 'x0', { r2Threshold: 0.1 });
    assert.deepEqual(cmp.points.map((p) => p.vertex), [0]);
  } finally {
    insNorm.free();
    insRawOnly.free();
  }

  // Loose-map ROI inference (analysed: null) keeps vertices with positive R^2 OR nR^2 so raw R^2
  // peak selection never drops a vertex with nR^2 <= 0, while scatter filters on thresholdR2Row (nR^2).
  const insLoose = createInspector(null, {
    maps: {
      values: ['R^2', 'nR^2', 'x0', 'y0'],
      vertices: 2,
      data: Float64Array.of(
        0.9, 0.4,
        0, 0.5,
        1, 2,
        3, 4,
      ),
    },
    raw: null,
    analysed: null,
    imaginary: null,
  }, { analysis: 'prf', hemisphere: 'lh' });
  try {
    assert.deepEqual(Array.from(insLoose.analysedVertices()), [0, 1]);
    assert.equal(insLoose.peakVertex().vertex, 0, 'Peak R^2 stays on the highest raw R^2 vertex even when nR^2 is 0');
    assert.equal(insLoose.peakVertex().value, 0.9);
    assert.deepEqual(insLoose.scatter('x0', 'y0', { r2Threshold: 0.1 }).points.map((p) => p.vertex), [1]);
  } finally {
    insLoose.free();
  }

  // Exact 'nR^2' takes precedence over an earlier 'nr2' alias, matching Viewer and seed gating.
  const insAlias = createInspector(null, {
    maps: {
      values: ['nr2', 'nR^2', 'x0', 'y0'],
      vertices: 2,
      data: Float64Array.of(
        0.9, 0.01,
        0.01, 0.9,
        1, 2,
        3, 4,
      ),
    },
    raw: null,
    analysed: Uint32Array.of(0, 1),
    imaginary: null,
  }, { analysis: 'prf', hemisphere: 'lh' });
  try {
    assert.equal(insAlias.thresholdR2Name, 'nR^2');
    assert.deepEqual(insAlias.scatter('x0', 'y0', { r2Threshold: 0.1 }).points.map((p) => p.vertex), [1]);
  } finally {
    insAlias.free();
  }
});
