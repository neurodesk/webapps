import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVENANCE_FORMAT,
  PROVENANCE_VERSION,
  buildAnalysisProvenance,
  buildMapFiles,
  giiMapFileName,
  inputRecord,
  modelFileName,
  provenanceFileName,
  serializeModelJson,
} from '../src/index.js';

test('model, provenance, and map file names follow the engine export convention including spaces', () => {
  assert.equal(modelFileName('lh_pRF_Gaussian'), 'lh_pRF_Gaussian_model.json');
  assert.equal(provenanceFileName('lh_pRF_Gaussian'), 'lh_pRF_Gaussian_provenance.json');
  assert.equal(giiMapFileName('lh_My Study_Rcp', 'R^2'), 'lh_My_Study_Rcp_r^2.gii');
  assert.equal(giiMapFileName('lh_My Study_Rcp', 'Noise Ceiling'), 'lh_My_Study_Rcp_noise_ceiling.gii');
  assert.equal(giiMapFileName('lh_My Study_Rcp', 'Polar'), 'lh_My Study_Rcp_pol.gii');
  assert.equal(giiMapFileName('lh_My Study_Rcp', 'Eccentricity'), 'lh_My Study_Rcp_ecc.gii');
  const files = [
    { name: 'lh_My Study_Rcp_pol.gii' },
    { name: 'lh_My Study_Rcp_ecc.gii' },
    { name: 'lh_My_Study_Rcp_r^2.gii' },
    { name: 'lh_My_Study_Rcp_noise_ceiling.gii' },
  ];
  assert.deepEqual(
    buildMapFiles('lh_My Study_Rcp', ['R^2', 'Noise Ceiling'], files),
    {
      'R^2': 'lh_My_Study_Rcp_r^2.gii',
      'Noise Ceiling': 'lh_My_Study_Rcp_noise_ceiling.gii',
      Polar: 'lh_My Study_Rcp_pol.gii',
      Eccentricity: 'lh_My Study_Rcp_ecc.gii',
    },
  );
  assert.deepEqual(inputRecord({ role: 'run', name: 'lh_uBars1.gii', bytes: 42 }), { role: 'run', name: 'lh_uBars1.gii', bytes: 42 });
  assert.deepEqual(
    inputRecord({ role: 'run', name: 'lh_uBars1.gii', bytes: 42, path: '/tmp/lh_uBars1.gii', sha256: 'abc' }),
    { role: 'run', name: 'lh_uBars1.gii', bytes: 42, path: '/tmp/lh_uBars1.gii', sha256: 'abc' },
  );
});

test('serializeModelJson keeps four-space indentation, trailing newline, and special model values', () => {
  const model = { Name: 'pRF_Gaussian', TR: 1, Hrf: 'Inf', Data_Precision: 'single', Custom: [1, 2] };
  const text = serializeModelJson(model);
  assert.ok(text.endsWith('\n'));
  assert.ok(text.includes('\n    "Name": "pRF_Gaussian"'));
  assert.deepEqual(JSON.parse(text), model);
});

test('buildAnalysisProvenance preserves legacy keys and records downstream metadata', () => {
  const model = { Name: 'pRF_Gaussian', TR: 1, Scaling_Factor: 9.5, Hrf: 'hrf_sub01' };
  const record = buildAnalysisProvenance({
    interface: 'web',
    version: '0.7.20261124',
    core: '0.1.0',
    analysis: 'prf',
    prefix: 'lh_pRF_Gaussian',
    model,
    precision: 'double',
    exportConvention: 'samsrf-10.4',
    arithmeticReference: 'current',
    options: { hemisphere: 'lh', normalise: 'zscore', combine: 'average' },
    inputs: [{ role: 'run', name: 'lh_uBars1.gii', bytes: 123 }],
    vertices: 100,
    analysedVertices: 10,
    maps: ['R^2', 'x0', 'y0'],
    mapFiles: { 'R^2': 'lh_pRF_Gaussian_r^2.gii', Polar: 'lh_pRF_Gaussian_pol.gii' },
    outputs: ['lh_pRF_Gaussian_r^2.gii', 'lh_pRF_Gaussian_pol.gii'],
    lossless: { file: 'lh_pRF_Gaussian_lossless.bin', sha256: 'abc' },
    subjectHrf: { file: 'hrf_sub01.mat', fP: [5.5, 15.5, 5, 2] },
    wallTimeSeconds: 1.2,
  });
  assert.equal(record.format, PROVENANCE_FORMAT);
  assert.equal(record.formatVersion, PROVENANCE_VERSION);
  assert.equal(record.modelFile, 'lh_pRF_Gaussian_model.json');
  assert.equal(record.arithmeticReference, 'current');
  assert.deepEqual(record.model, model);
  assert.deepEqual(record.lossless, { file: 'lh_pRF_Gaussian_lossless.bin', sha256: 'abc' });
  assert.deepEqual(record.subjectHrf, { file: 'hrf_sub01.mat', fP: [5.5, 15.5, 5, 2] });
  assert.equal(record.vertices, 100);
  assert.equal(record.analysedVertices, 10);
  assert.equal(record.wallTimeSeconds, 1.2);
});
