import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as samsrf from '../src/node.js';
import { main, parseCommandLine } from '../src/cli.js';
import { MODELS } from '../validation/example-inputs.mjs';
import { giftiRun, matFile } from './fixtures.js';

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(), 'samsrf-mapsets-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** Minimal ZIP writer (method 0 or 8) to exercise unzipSyncNode without extra dependencies. */
function makeZip(files, compress = true) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const payload = compress ? new Uint8Array(deflateRawSync(data)) : data;
    const method = compress ? 8 : 0;
    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    centralParts.push(cd);
    offset += local.length;
  }
  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centralParts.length, true);
  ev.setUint16(10, centralParts.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

test('readMapSet loads lossless ZIPs, loose bilateral GIfTIs, and 3D NIfTIs cleanly', async () => {
  const maps = {
    values: ['R^2', 'x0', 'y0', 'Sigma', 'RLat', 'ULat', 'RDisp', 'UDisp', 'AmpRat'],
    vertices: 4,
    data: Float64Array.from([
      0.8, 0.9, 0.7, 0,
      1.1, -0.5, 0.2, 0,
      -0.3, 0.4, 0.8, 0,
      1.5, 2.0, 1.2, 0,
      6.0, 5.5, 6.5, 0,
      16.0, 15.0, 17.0, 0,
      1.0, 1.1, 0.9, 0,
      1.0, 1.0, 1.2, 0,
      6.0, 5.0, 7.0, 0,
    ]),
  };
  const lossless = samsrf.writeLossless({
    maps,
    raw: null,
    analysed: Uint32Array.of(0, 1, 2),
    imaginary: null,
    arithmeticReference: 'current',
  }, { precision: 'double' });
  const zip = makeZip({
    'lh_pRF_Hrf_lossless.bin': lossless,
    'lh_pRF_Hrf_provenance.json': new TextEncoder().encode(JSON.stringify({ prefix: 'lh_pRF_Hrf', options: { hemisphere: 'lh' } })),
  });
  const loaded = await samsrf.readMapSet([{ name: 'lh_pRF_Hrf_maps.zip', bytes: zip }], { unzip: samsrf.unzipSyncNode });
  assert.equal(loaded.space, 'surface');
  assert.equal(loaded.hemisphere, 'lh');
  assert.equal(loaded.vertices, 4);
  assert.equal(loaded.precision, 'float64');
  assert.deepEqual(Array.from(loaded.maps.get('Sigma')), [1.5, 2.0, 1.2, 0]);

  const vh = samsrf.extractVertexHrfMaps(loaded);
  assert.deepEqual(vh.values, [...samsrf.VERTEX_HRF_PARAMS]);
  assert.equal(vh.vertices, 4);
  assert.equal(vh.data[0], 6.0);
  assert.equal(vh.data[4 * 4 + 2], 7.0);

  // Unequal bilateral LH (3) + RH (2) loose GIfTIs
  const lhGiis = samsrf.exportGiis({ values: ['R^2', 'x0', 'y0', 'Sigma'], vertices: 3, data: Float64Array.from([0.8, 0.7, 0, 1, 2, 0, -1, 0.5, 0, 1.5, 2.5, 0]) }, 'lh_pRF_Gauss');
  const rhGiis = samsrf.exportGiis({ values: ['R^2', 'x0', 'y0', 'Sigma'], vertices: 2, data: Float64Array.from([0.9, 0.6, -2, -1, 0.2, 0.4, 1.1, 1.9]) }, 'rh_pRF_Gauss');
  const bilat = await samsrf.readMapSet([...lhGiis, ...rhGiis]);
  assert.equal(bilat.hemisphere, 'bi');
  assert.equal(bilat.nvertLh, 3);
  assert.equal(bilat.vertices, 5);
  assert.deepEqual(Array.from(bilat.maps.get('x0')), [1, 2, 0, -2, -1]);

  // Bilateral geometry validation rejects mismatched nvertLh with same total vertex count
  assert.throws(
    () => samsrf.validateMapSetGeometry(bilat, { space: 'surface', hemisphere: 'bi', vertices: 5, nvertLh: 2 }, 'Seed maps'),
    /bilateral LH\/RH split \(3\/2\) differs from the runs \(2\/3\)/,
  );

  // Legacy R/U alias accepted for AmpRat and missing/no-HRF errors match upstream
  const ruSet = {
    values: ['RLat', 'ULat', 'RDisp', 'UDisp', 'R/U'],
    vertices: 2,
    data: Float64Array.of(6, 5, 16, 15, 1, 1, 1, 1, 6, 4),
  };
  const extractedRu = samsrf.extractVertexHrfMaps(ruSet);
  assert.deepEqual(extractedRu.values, [...samsrf.VERTEX_HRF_PARAMS]);
  assert.deepEqual(Array.from(extractedRu.data.subarray(8, 10)), [6, 4]);

  assert.throws(
    () => samsrf.extractVertexHrfMaps({ values: ['R^2', 'x0', 'y0'], vertices: 2, data: new Float64Array(6) }),
    /This data file does not contain HRF fits!/,
  );
  assert.throws(
    () => samsrf.extractVertexHrfMaps({ values: ['RLat', 'ULat'], vertices: 2, data: new Float64Array(4) }),
    /missing RDisp, UDisp, AmpRat/,
  );

  // Volumetric 3D NIfTIs
  const vol = {
    dims: [2, 2, 1],
    pixdim: [2, 2, 2],
    affine: [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]],
    sformCode: 1,
    qformCode: 0,
    xyztUnits: 2,
  };
  const niis = samsrf.exportNiis({ values: ['R^2', 'x0', 'y0', 'Sigma'], vertices: 4, data: Float64Array.from([0.9, 0.8, 0, 0, 1, -1, 0, 0, 0.5, -0.5, 0, 0, 1.5, 2.5, 0, 0]) }, 'vol_pRF_Gauss', vol);
  const loadedVol = await samsrf.readMapSet(niis);
  assert.equal(loadedVol.space, 'volume');
  assert.equal(loadedVol.hemisphere, 'vol');
  assert.equal(loadedVol.vertices, 4);
  assert.deepEqual(loadedVol.volume.dims, [2, 2, 1]);
});

test('autoSeedMapping and buildSeedMatrix map Gaussian prefits to DoG and CSS+HRF safely', () => {
  const dogModel = {
    Name: 'pRF_DoG',
    Prf_Function: '@(P,ApWidth)prf_dog_rf(P(1),P(2),P(3),P(4),P(5),ApWidth)',
    Param_Names: ['x0', 'y0', 'Centre', 'Surround', 'Delta'],
    Compressive_Nonlinearity: false,
    Hrf: 0,
  };
  const auto = samsrf.autoSeedMapping(dogModel, ['R^2', 'x0', 'y0', 'Sigma', 'Beta', 'Baseline', 'Polar', 'Eccentricity']);
  assert.deepEqual(auto, {
    x0: { mode: 'source', source: 'x0', scale: 1 },
    y0: { mode: 'source', source: 'y0', scale: 1 },
    Centre: { mode: 'source', source: 'Sigma', scale: Math.SQRT2 },
    Surround: { mode: 'source', source: 'Sigma', scale: 2 },
    Delta: { mode: 'constant', value: 0.5 },
  });

  // Coordinate-domain (P, X, Y) and multi-line standard prf_dog_rf also get the balanced triple.
  const dogXyModel = {
    ...dogModel,
    Prf_Function: '@(P, X, Y) prf_dog_rf(P(1), P(2), P(3), P(4), P(5), X, Y)',
  };
  assert.deepEqual(
    samsrf.autoSeedMapping(dogXyModel, ['R^2', 'x0', 'y0', 'Sigma']).Delta,
    { mode: 'constant', value: 0.5 },
  );
  const dogMultilineModel = {
    ...dogModel,
    Prf_Function: '@(P, ApWidth)\n  prf_dog_rf(\n    P(1), P(2),\n    P(3), P(4), P(5),\n    ApWidth\n  )',
  };
  assert.deepEqual(
    samsrf.autoSeedMapping(dogMultilineModel, ['R^2', 'x0', 'y0', 'Sigma']).Delta,
    { mode: 'constant', value: 0.5 },
  );

  const sourceSet = {
    label: 'lh_pRF_Gaussian',
    space: 'surface',
    hemisphere: 'lh',
    nvertLh: null,
    vertices: 2,
    values: ['R^2', 'x0', 'y0', 'Sigma', 'RLat'],
    data: Float64Array.of(0.8, 0.0, 1.0, 0.0, -0.5, 0.0, 1.5, 0.0, 5.2, 0.0),
    maps: new Map([
      ['R^2', Float64Array.of(0.8, 0.0)],
      ['x0', Float64Array.of(1.0, 0.0)],
      ['y0', Float64Array.of(-0.5, 0.0)],
      ['Sigma', Float64Array.of(1.5, 0.0)],
      ['RLat', Float64Array.of(5.2, 0.0)],
    ]),
  };

  assert.throws(
    () => samsrf.buildSeedMatrix(dogModel, sourceSet, { ...auto, Delta: { mode: 'unset' } }),
    /Seed parameter "Delta" has no seed assigned/,
  );

  // Non-DoG custom models with Delta (or custom Prf_Function expressions that change Delta's meaning)
  // leave Delta unset so the caller supplies it explicitly.
  const customDelta = { Name: 'Custom', Param_Names: ['x0', 'y0', 'Delta'], Compressive_Nonlinearity: false, Hrf: 0 };
  assert.deepEqual(samsrf.autoSeedMapping(customDelta, ['R^2', 'x0', 'y0', 'Sigma']).Delta, { mode: 'unset' });
  const squaredDeltaDog = {
    ...dogModel,
    Prf_Function: '@(P,ApWidth)prf_dog_rf(P(1),P(2),P(3),P(4),P(5)^2,ApWidth)',
  };
  const squaredAuto = samsrf.autoSeedMapping(squaredDeltaDog, ['R^2', 'x0', 'y0', 'Sigma']);
  assert.deepEqual(squaredAuto.Delta, { mode: 'unset' });
  assert.deepEqual(squaredAuto.Centre, { mode: 'source', source: 'Sigma', scale: 1 });
  assert.throws(
    () => samsrf.buildSeedMatrix(squaredDeltaDog, sourceSet, squaredAuto),
    /Seed parameter "Delta" has no seed assigned/,
  );

  const built = samsrf.buildSeedMatrix(dogModel, sourceSet, auto);
  assert.deepEqual(built.values, ['R^2', 'x0', 'y0', 'Centre', 'Surround', 'Delta']);
  assert.deepEqual(Array.from(built.data.subarray(0, 2)), [0.8, 0.0]);
  assert.ok(Math.abs(built.data[6] - 1.5 * Math.SQRT2) < 1e-12);
  assert.equal(built.data[7], 0.0);
  assert.deepEqual(Array.from(built.data.subarray(8, 10)), [3.0, 0.0]);
  assert.deepEqual(Array.from(built.data.subarray(10, 12)), [0.5, 0.5]);

  // CSS + Hrf=Inf with seeded RLat automatically emits explicit Exponent=1 + all 5 HRF rows (n+6, never n+5)
  const cssHrfModel = {
    Name: 'pRF_CSS_HRF',
    Param_Names: ['x0', 'y0', 'Sigma'],
    Compressive_Nonlinearity: true,
    Hrf: 'Inf',
  };
  const cssMapping = samsrf.autoSeedMapping(cssHrfModel, sourceSet.values);
  assert.deepEqual(cssMapping.Exponent, { mode: 'default' });
  assert.deepEqual(cssMapping.RLat, { mode: 'source', source: 'RLat', scale: 1 });
  assert.deepEqual(cssMapping.ULat, { mode: 'default' });
  const cssSeed = samsrf.buildSeedMatrix(cssHrfModel, sourceSet, cssMapping);
  assert.deepEqual(cssSeed.values, ['R^2', 'x0', 'y0', 'Sigma', 'Exponent', 'RLat', 'ULat', 'RDisp', 'UDisp', 'AmpRat']);
  assert.deepEqual(Array.from(cssSeed.data.subarray(4 * 2, 5 * 2)), [1, 1]);
  assert.deepEqual(Array.from(cssSeed.data.subarray(5 * 2, 6 * 2)), [5.2, 0]);
  assert.deepEqual(Array.from(cssSeed.data.subarray(6 * 2, 7 * 2)), [16, 16]);
});

test('CLI supports --seed-maps / --seed-map and vertex-wise --hrf with lossless v2 inspector replay', async (t) => {
  const work = scratch(t);
  const volumes = 60;
  const runPath = join(work, 'lh_run.gii');
  const apertures = join(work, 'aps.mat');
  const pixel = (p) => Float64Array.from({ length: volumes }, (_, n) => Number((n + 3 * p) % 8 < 2));
  const frames = Array.from({ length: volumes }, (_, n) => [0, 1, 2, 3].map((p) => pixel(p)[n])).flat();
  writeFileSync(apertures, matFile({ ApFrm: { dims: [2, 2, volumes], data: frames } }));

  const ap = samsrf.readAperturesFile(apertures);
  const apBytes = ap.serialize();
  const xy = ap.scaledXy(1);
  const p0 = [5.0, 14.0, 1.0, 1.0, 5.0];
  const p1 = [7.5, 17.5, 1.3, 1.2, 7.0];
  const k0 = samsrf.hrf.doublegamma(1, p0);
  const k1 = samsrf.hrf.doublegamma(1, p1);
  const pred0 = samsrf.hrf.convolve(samsrf.predictTimecourse(samsrf.prfProfile('prf_gaussian_rf', [-0.5, 0.5, 0.5], xy), ap), k0);
  const pred1 = samsrf.hrf.convolve(samsrf.predictTimecourse(samsrf.prfProfile('prf_gaussian_rf', [0.5, -0.5, 0.6], xy), ap), k1);
  const pred2 = samsrf.hrf.convolve(samsrf.predictTimecourse(samsrf.prfProfile('prf_gaussian_rf', [0.2, 0.2, 0.5], xy), ap), k0);
  ap.free();
  writeFileSync(runPath, giftiRun([Array.from(pred0), Array.from(pred1), Array.from(pred2)]));

  // Vertex 2 has zero HRF params (unfitted upstream) -> should propagate NaN/0 cleanly
  const hrfMaps = {
    values: [...samsrf.VERTEX_HRF_PARAMS],
    vertices: 3,
    data: Float64Array.from([
      p0[0], p1[0], 0,
      p0[1], p1[1], 0,
      p0[2], p1[2], 0,
      p0[3], p1[3], 0,
      p0[4], p1[4], 0,
    ]),
  };
  const hrfGiis = samsrf.exportGiis(hrfMaps, 'lh_hrf_fits');
  const hrfPaths = [];
  for (const { name, bytes } of hrfGiis) {
    const file = join(work, name);
    writeFileSync(file, bytes);
    hrfPaths.push(file);
  }

  // Write a prior Gaussian seed map set
  const priorMaps = {
    values: ['R^2', 'x0', 'y0', 'Sigma'],
    vertices: 3,
    data: Float64Array.from([
      0.9, 0.9, 0.9,
      -0.45, 0.45, 0.2,
      0.45, -0.45, 0.2,
      0.5, 0.6, 0.5,
    ]),
  };
  const priorLossless = join(work, 'lh_prior_lossless.bin');
  writeFileSync(priorLossless, samsrf.writeLossless({
    maps: priorMaps,
    raw: null,
    analysed: Uint32Array.of(0, 1, 2),
    imaginary: null,
    arithmeticReference: 'current',
  }, { precision: 'double' }));

  const prfModelPath = join(work, 'prf_vertex_hrf.json');
  const prfModel = {
    ...MODELS.prf,
    Name: 'SeededVertexHrf',
    Hrf: 'lh_hrf_fits',
    TR: 1,
    Scaling_Factor: 1,
    Aperture_File: 'aps',
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
    Coarse_Fit_Only: false,
  };
  writeFileSync(prfModelPath, JSON.stringify(prfModel));

  const parsed = parseCommandLine([
    'prf', prfModelPath, join(work, 'out'),
    '--runs', runPath, '--apertures', apertures,
    '--hrf', ...hrfPaths,
    '--seed-maps', priorLossless,
    '--seed-map', 'Sigma=Sigma*1.1',
  ]);
  assert.equal(parsed.vertexHrf.length, 5);
  assert.deepEqual(parsed.seedMaps, [priorLossless]);
  assert.deepEqual(parsed.seedMapSpecs, ['Sigma=Sigma*1.1']);

  const outPrf = join(work, 'out-prf');
  const stdout = { text: '', write(s) { this.text += s; } };
  const stderr = { text: '', write(s) { this.text += s; } };
  const code = await main([
    'prf', prfModelPath, outPrf,
    '--runs', runPath, '--apertures', apertures,
    '--hrf', ...hrfPaths,
    '--seed-maps', priorLossless,
    '--seed-map', 'Sigma=Sigma*1.1',
    '--no-normalise', '--shards', '2',
  ], { stdout, stderr });
  assert.equal(code, 0, stderr.text);

  const merged = samsrf.readLossless(new Uint8Array(readFileSync(join(outPrf, 'lh_SeededVertexHrf_lossless.bin'))));
  assert.ok(merged.vertexHrf, 'lossless v2 persists vertexHrf maps');
  assert.deepEqual(merged.vertexHrf.values, [...samsrf.VERTEX_HRF_PARAMS]);
  const r2 = merged.maps.data.subarray(0, 3);
  assert.ok(r2[0] > 0.99, `vertex 0 fit with its own HRF: R^2=${r2[0]}`);
  assert.ok(r2[1] > 0.99, `vertex 1 fit with its own HRF: R^2=${r2[1]}`);
  assert.ok(Number.isNaN(r2[2]) || r2[2] === 0, `vertex 2 zero HRF propagates unfitted: R^2=${r2[2]}`);

  const prov = JSON.parse(readFileSync(join(outPrf, 'lh_SeededVertexHrf_provenance.json'), 'utf8'));
  assert.ok(prov.vertexHrf);
  assert.ok(prov.seedFineFit);

  // Inspector replays vertex-wise HRF directly from lossless v2 without needing separate HRF files!
  const inputs = samsrf.readAnalysisInputs({ runs: [runPath], apertures, normalise: 'none' });
  const inspector = samsrf.createInspector(
    { kind: 'prf', model: JSON.stringify(prfModel), apertures: apBytes, data: inputs.data },
    merged,
    { analysis: 'prf', model: prfModel },
  );
  try {
    const tc0 = inspector.timecourse(0);
    const tc1 = inspector.timecourse(1);
    assert.equal(tc0.parity, 'exact', tc0.note);
    assert.equal(tc1.parity, 'exact', tc1.note);
    assert.ok(Math.abs(tc0.traceR2 - r2[0]) < 1e-4);
    assert.ok(Math.abs(tc1.traceR2 - r2[1]) < 1e-4);
  } finally {
    inspector.free();
  }

  // Inspector without vertexHrf refuses silent canonical fallback
  const stripped = { ...merged };
  delete stripped.vertexHrf;
  const missingInspector = samsrf.createInspector(
    { kind: 'prf', model: JSON.stringify(prfModel), apertures: apBytes, data: inputs.data },
    stripped,
    { analysis: 'prf', model: prfModel },
  );
  try {
    const tc0 = missingInspector.timecourse(0);
    assert.equal(tc0.parity, 'missing-hrf');
  } finally {
    missingInspector.free();
  }

  // Reverse correlation with vertex-wise HRF + lossless v2 inspector replay
  const rcModelPath = join(work, 'rc_vertex_hrf.json');
  const rcModel = { Name: 'RcVertexHrf', Scaling_Factor: 1, TR: 1, Hrf: 'lh_hrf_fits', Aperture_File: 'aps' };
  writeFileSync(rcModelPath, JSON.stringify(rcModel));
  const outRc = join(work, 'out-rc');
  const rcStderr = { text: '', write(s) { this.text += s; } };
  const rcCode = await main([
    'rc', rcModelPath, outRc,
    '--runs', runPath, '--apertures', apertures,
    '--hrf', ...hrfPaths,
    '--no-normalise',
  ], { stdout: { write() {} }, stderr: rcStderr });
  assert.equal(rcCode, 0, rcStderr.text);
  const rcMerged = samsrf.readLossless(new Uint8Array(readFileSync(join(outRc, 'lh_RcVertexHrf_Rcp_lossless.bin'))));
  assert.ok(rcMerged.vertexHrf);
  const rcInspector = samsrf.createInspector(
    { kind: 'rc', model: JSON.stringify(rcModel), apertures: apBytes, data: inputs.data },
    rcMerged,
    { analysis: 'rc', model: rcModel },
  );
  try {
    const tc0 = rcInspector.timecourse(0);
    const tc1 = rcInspector.timecourse(1);
    assert.equal(tc0.parity, 'exact', tc0.note);
    assert.equal(tc1.parity, 'exact', tc1.note);
  } finally {
    rcInspector.free();
  }
});

test('non-ASCII Hrf strings, Inf/Infinity classification parity, CLI --hrf before command, and extra-map geometry checks', () => {
  // B1 + B2: Rust and JS agree on Inf/Infinity spellings and non-ASCII labels never panic WASM.
  for (const spelling of ['Inf', 'inf', 'INF', 'Infinity', ' Inf ']) {
    assert.equal(samsrf.isFitHrf(spelling), true, spelling);
    assert.equal(samsrf.isVertexHrf(spelling), false, spelling);
    const parsed = samsrf.parseModel('rc', JSON.stringify({ Name: 'M', Scaling_Factor: 1, TR: 1, Hrf: spelling, Aperture_File: 'aps' }));
    assert.equal(parsed.hrf.type, 'fit', spelling);
  }
  for (const label of ['Andé_maps', 'Renée', '日本語_hrf']) {
    assert.equal(samsrf.isVertexHrf(label), true, label);
    const parsed = samsrf.parseModel('rc', JSON.stringify({ Name: 'M', Scaling_Factor: 1, TR: 1, Hrf: label, Aperture_File: 'aps' }));
    assert.equal(parsed.hrf.type, 'vertexWiseFile', label);
    assert.equal(parsed.hrf.file, label);
  }

  // B4: extra-only seed maps still validate opposite hemispheres against each other.
  const model = { Name: 'G', Param_Names: ['x0', 'y0', 'Sigma'], Hrf: 0 };
  const lhExtra = { name: 'lh_x0.gii', label: 'lh_x0', space: 'surface', hemisphere: 'lh', nvertLh: null, vertices: 3, data: Float64Array.of(1, 2, 3), volume: null };
  const rhExtra = { name: 'rh_y0.gii', label: 'rh_y0', space: 'surface', hemisphere: 'rh', nvertLh: null, vertices: 3, data: Float64Array.of(1, 2, 3), volume: null };
  assert.throws(
    () => samsrf.buildSeedMatrix(model, null, {
      x0: { mode: 'file', file: 'lh_x0.gii', scale: 1 },
      y0: { mode: 'file', file: 'rh_y0.gii', scale: 1 },
      Sigma: { mode: 'constant', value: 1 },
    }, { extraMaps: new Map([['lh_x0.gii', lhExtra], ['rh_y0.gii', rhExtra]]) }),
    /hemisphere "rh"/,
  );

  // NB8: --hrf hrf_fit.mat placed before the positional subcommand does not swallow the subcommand.
  const parsedBefore = parseCommandLine(['--hrf', 'hrf_fit.mat', 'rc', 'm.json', 'out', '--runs', 'lh_1.gii', '--apertures', 'aps.mat']);
  assert.equal(parsedBefore.kind, 'rc');
  assert.equal(parsedBefore.subjectHrf, 'hrf_fit.mat');
});

test('readMapSet rejects mixed prefixes, validateMapSetGeometry requires bilateral split & volume grid, and unzipSyncNode handles empty deflated entries', async () => {
  // Mixed subject prefixes rejected even when vertex counts match
  const aGiis = samsrf.exportGiis({ values: ['RLat', 'ULat'], vertices: 2, data: Float64Array.of(6, 5, 16, 15) }, 'lh_subjectA');
  const bGiis = samsrf.exportGiis({ values: ['RDisp', 'UDisp', 'AmpRat'], vertices: 2, data: Float64Array.of(1, 1, 1, 1, 6, 5) }, 'lh_subjectB');
  await assert.rejects(() => samsrf.readMapSet([...aGiis, ...bGiis]), /mixes multiple prefixes/i);

  // Standalone bilateral lossless without nvertLh is refused for bilateral runs
  assert.throws(
    () => samsrf.validateMapSetGeometry(
      { space: 'surface', hemisphere: 'bi', nvertLh: null, vertices: 5, volume: null },
      { space: 'surface', hemisphere: 'bi', nvertLh: 3, vertices: 5, volume: null },
      'Vertex HRF',
    ),
    /missing the bilateral LH\/RH vertex split/,
  );

  // Volumetric map set missing volume affine descriptor is refused
  const vol = {
    dims: [2, 2, 1],
    pixdim: [2, 2, 2],
    affine: [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]],
    sformCode: 1,
    qformCode: 0,
    xyztUnits: 2,
  };
  assert.throws(
    () => samsrf.validateMapSetGeometry(
      { space: 'volume', hemisphere: 'vol', nvertLh: null, vertices: 4, volume: null },
      { space: 'volume', hemisphere: 'vol', nvertLh: null, vertices: 4, volume: vol },
      'Seed maps',
    ),
    /missing volumetric grid\/affine metadata/,
  );

  // Zero-length deflated ZIP entry decodes cleanly
  const zip = makeZip({ 'empty.txt': new Uint8Array(0), 'hello.txt': new TextEncoder().encode('ok') }, true);
  const unzipped = samsrf.unzipSyncNode(zip);
  assert.equal(unzipped['empty.txt'].length, 0);
  assert.equal(new TextDecoder().decode(unzipped['hello.txt']), 'ok');

  // Inspector handles spec.vertexHrf overriding a model with Hrf: "Inf"
  const volumes = 40;
  const onsets = [[2, 20], [8, 26], [14, 32], [17, 35]];
  const pixel = (p) => Float64Array.from({ length: volumes }, (_, n) => Number(onsets[p].some((o) => n >= o && n < o + 2)));
  const frames = Array.from({ length: volumes }, (_, n) => [0, 1, 2, 3].map((p) => pixel(p)[n])).flat();
  const ap = samsrf.readApertures(matFile({ ApFrm: { dims: [2, 2, volumes], data: frames } }), 'mat');
  const apBytes = ap.serialize();
  const xy = ap.scaledXy(1);
  const p0 = [5.5, 15.0, 1.0, 1.0, 5.5];
  const course = samsrf.hrf.convolve(samsrf.predictTimecourse(samsrf.prfProfile('prf_gaussian_rf', [-0.5, 0.5, 0.5], xy), ap), samsrf.hrf.doublegamma(1, p0));
  ap.free();
  const infModel = {
    ...MODELS.prf,
    Name: 'OverrideInf',
    Hrf: 'Inf',
    TR: 1,
    Scaling_Factor: 1,
    Aperture_File: 'aps',
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.01,
  };
  const vertexHrf = { values: [...samsrf.VERTEX_HRF_PARAMS], vertices: 1, data: Float64Array.from(p0) };
  const spec = { kind: 'prf', model: JSON.stringify(infModel), apertures: apBytes, vertexHrf, data: { volumes, vertices: Uint32Array.of(0), courses: course }, totalVertices: 1 };
  const job = samsrf.createJob(spec);
  let merged;
  try {
    merged = samsrf.runJob(job);
  } finally {
    job.free();
  }
  const inspector = samsrf.createInspector(spec, merged, { analysis: 'prf', model: infModel });
  try {
    const tc = inspector.timecourse(0);
    assert.equal(tc.parity, 'exact', tc.note);
  } finally {
    inspector.free();
  }
});

test('buildSeedMatrix selects stored nR^2 then R^2 then synthetic without per-vertex fallback', () => {
  const model = {
    Name: 'pRF_Gaussian',
    Param_Names: ['x0', 'y0', 'Sigma'],
    Compressive_Nonlinearity: false,
    Hrf: 0,
  };
  // 5 vertices exercising:
  // v0: raw R^2=0.06 (<0.1) vs nR^2=0.20 (>=0.1) — opposite sides of threshold
  // v1: exact equality nR^2=0.10
  // v2: negative noise ceiling -> stored nR^2 = -0 (passes >=0, fails >=0.01)
  // v3: zero noise ceiling -> stored nR^2 = NaN, raw R^2 = 0 (must NOT fall back per-vertex to raw R^2)
  // v4: NaN noise ceiling -> stored nR^2 = NaN, raw R^2 = 0.5 (must NOT fall back per-vertex to raw R^2)
  const vertices = 5;
  const nR2 = Float64Array.from([0.2, 0.1, -0, Number.NaN, Number.NaN]);
  const rawR2 = Float64Array.from([0.06, 0.05, 0, 0, 0.5]);
  const x0 = Float64Array.from([1, 2, 3, 4, 5]);
  const y0 = Float64Array.from([1, 2, 3, 4, 5]);
  const sigma = Float64Array.from([1, 1, 1, 1, 1]);
  const withBoth = {
    label: 'lh_pRF_Gaussian',
    space: 'surface',
    hemisphere: 'lh',
    nvertLh: null,
    vertices,
    values: ['R^2', 'nR^2', 'x0', 'y0', 'Sigma'], // intentionally R^2 before nR^2
    data: new Float64Array(vertices * 5),
    maps: new Map([
      ['R^2', rawR2],
      ['nR^2', nR2],
      ['x0', x0],
      ['y0', y0],
      ['Sigma', sigma],
    ]),
  };
  const mapping = samsrf.autoSeedMapping(model, withBoth.values);

  // Default ('auto') prefers nR^2 regardless of insertion order and preserves -0 / NaN verbatim.
  const autoBuilt = samsrf.buildSeedMatrix(model, withBoth, mapping);
  assert.equal(autoBuilt.qualityRow, 'nR^2');
  assert.deepEqual(autoBuilt.values, ['nR^2', 'x0', 'y0', 'Sigma']);
  assert.equal(autoBuilt.data[0], 0.2);
  assert.equal(autoBuilt.data[1], 0.1);
  assert.ok(Object.is(autoBuilt.data[2], -0), 'preserves -0 from negative ceiling');
  assert.ok(Number.isNaN(autoBuilt.data[3]), 'preserves NaN from zero ceiling without per-vertex fallback');
  assert.ok(Number.isNaN(autoBuilt.data[4]), 'preserves NaN from NaN ceiling without per-vertex fallback');

  // Explicit qualityRow: 'R^2' selects stored raw R^2.
  const rawBuilt = samsrf.buildSeedMatrix(model, withBoth, mapping, { qualityRow: 'R^2' });
  assert.equal(rawBuilt.qualityRow, 'R^2');
  assert.deepEqual(rawBuilt.values, ['R^2', 'x0', 'y0', 'Sigma']);
  assert.deepEqual(Array.from(rawBuilt.data.subarray(0, vertices)), [0.06, 0.05, 0, 0, 0.5]);

  // Missing nR^2 falls back to stored R^2.
  const onlyRaw = {
    ...withBoth,
    values: ['R^2', 'x0', 'y0', 'Sigma'],
    maps: new Map([['R^2', rawR2], ['x0', x0], ['y0', y0], ['Sigma', sigma]]),
  };
  const fallbackRaw = samsrf.buildSeedMatrix(model, onlyRaw, mapping);
  assert.equal(fallbackRaw.qualityRow, 'R^2');
  assert.equal(fallbackRaw.values[0], 'R^2');
  assert.deepEqual(Array.from(fallbackRaw.data.subarray(0, vertices)), [0.06, 0.05, 0, 0, 0.5]);
  assert.throws(
    () => samsrf.buildSeedMatrix(model, onlyRaw, mapping, { qualityRow: 'nR^2' }),
    /does not contain an nR\^2 row/,
  );

  // Missing both quality rows synthesizes 1 where finite base seeds, 0 where NaN.
  const noQuality = {
    ...withBoth,
    values: ['x0', 'y0', 'Sigma'],
    maps: new Map([
      ['x0', Float64Array.from([1, Number.NaN, 3, 4, 5])],
      ['y0', y0],
      ['Sigma', sigma],
    ]),
  };
  const synthBuilt = samsrf.buildSeedMatrix(model, noQuality, mapping);
  assert.equal(synthBuilt.qualityRow, 'synthetic');
  assert.equal(synthBuilt.values[0], 'R^2');
  assert.deepEqual(Array.from(synthBuilt.data.subarray(0, vertices)), [1, 0, 1, 1, 1]);

  assert.throws(
    () => samsrf.buildSeedMatrix(model, withBoth, mapping, { qualityRow: 'invalid' }),
    /Unknown seed qualityRow/,
  );

  // End-to-end engine check: Fine_Fit_Threshold gates on nR^2 (row 0) rather than raw R^2.
  const volumes = 40;
  const onsets = [[2, 20], [8, 26], [14, 32], [17, 35]];
  const pixel = (p) => Float64Array.from({ length: volumes }, (_, n) => Number(onsets[p].some((o) => n >= o && n < o + 2)));
  const frames = Array.from({ length: volumes }, (_, n) => [0, 1, 2, 3].map((p) => pixel(p)[n])).flat();
  const ap = samsrf.readApertures(matFile({ ApFrm: { dims: [2, 2, volumes], data: frames } }), 'mat');
  const apBytes = ap.serialize();
  const xy = ap.scaledXy(1);
  const kernel = samsrf.hrf.spmCanonical(1);
  const trueCourse = samsrf.hrf.convolve(samsrf.predictTimecourse(samsrf.prfProfile('prf_gaussian_rf', [-0.5, 0.5, 0.5], xy), ap), kernel);
  ap.free();
  const courses = new Float64Array(2 * volumes);
  courses.set(trueCourse, 0);
  courses.set(trueCourse, volumes);
  // v0: raw R^2=0.05 (<0.1), nR^2=0.25 (>=0.1) -> passes under nR^2 and gets fine-fitted toward (-0.5, 0.5, 0.5)
  // v1: raw R^2=0.50 (>=0.1), nR^2=0.05 (<0.1) -> gated out under nR^2, keeps seed params (0.4, -0.4, 0.8) and R^2=0.05
  const seedSet = {
    label: 'lh_prefit',
    space: 'surface',
    hemisphere: 'lh',
    nvertLh: null,
    vertices: 2,
    values: ['R^2', 'nR^2', 'x0', 'y0', 'Sigma'],
    data: new Float64Array(10),
    maps: new Map([
      ['R^2', Float64Array.of(0.05, 0.5)],
      ['nR^2', Float64Array.of(0.25, 0.05)],
      ['x0', Float64Array.of(-0.4, -0.4)],
      ['y0', Float64Array.of(0.4, 0.4)],
      ['Sigma', Float64Array.of(0.6, 0.6)],
    ]),
  };
  const fitModel = {
    ...MODELS.prf,
    Name: 'SeedGateNorm',
    Hrf: 0,
    TR: 1,
    Scaling_Factor: 1,
    Aperture_File: 'aps',
    Polar_Search_Space: false,
    Param1: [-0.5, 0.5],
    Param2: [-0.5, 0.5],
    Param3: [0.5],
    Fine_Fit_Threshold: 0.1,
    Seed_Fine_Fit: 'lh_prefit',
  };
  const seedFineFit = samsrf.buildSeedMatrix(fitModel, seedSet, samsrf.autoSeedMapping(fitModel, seedSet.values));
  assert.equal(seedFineFit.qualityRow, 'nR^2');
  const job = samsrf.createJob({
    kind: 'prf',
    model: JSON.stringify(fitModel),
    apertures: apBytes,
    seedFineFit,
    data: { volumes, vertices: Uint32Array.of(0, 1), courses },
    totalVertices: 2,
  });
  let merged;
  try {
    merged = samsrf.runJob(job);
  } finally {
    job.free();
  }
  const r2Idx = merged.maps.values.indexOf('R^2');
  const x0Idx = merged.maps.values.indexOf('x0');
  assert.ok(merged.maps.data[r2Idx * 2 + 0] > 0.99, `v0 should be fine-fitted via nR^2=0.25 >= 0.1, got R^2=${merged.maps.data[r2Idx * 2 + 0]}`);
  assert.notEqual(merged.maps.data[x0Idx * 2 + 0], -0.4, 'v0 x0 moved away from seed during fine fit');
  assert.equal(merged.maps.data[r2Idx * 2 + 1], 0, 'v1 below nR^2 threshold is gated out (R^2 = 0)');
  assert.equal(merged.maps.data[x0Idx * 2 + 1], 0, 'v1 below nR^2 threshold is gated out (x0 = 0)');

  // Reversing to qualityRow: 'R^2' flips which vertex clears Fine_Fit_Threshold=0.1.
  const rawSeedFineFit = samsrf.buildSeedMatrix(fitModel, seedSet, samsrf.autoSeedMapping(fitModel, seedSet.values), { qualityRow: 'R^2' });
  const rawJob = samsrf.createJob({
    kind: 'prf',
    model: JSON.stringify(fitModel),
    apertures: apBytes,
    seedFineFit: rawSeedFineFit,
    data: { volumes, vertices: Uint32Array.of(0, 1), courses },
    totalVertices: 2,
  });
  let rawMerged;
  try {
    rawMerged = samsrf.runJob(rawJob);
  } finally {
    rawJob.free();
  }
  assert.equal(rawMerged.maps.data[r2Idx * 2 + 0], 0, 'v0 below raw R^2 threshold is gated out');
  assert.equal(rawMerged.maps.data[x0Idx * 2 + 0], 0, 'v0 below raw R^2 threshold is gated out');
  assert.ok(rawMerged.maps.data[r2Idx * 2 + 1] > 0.99, 'v1 above raw R^2 threshold is fine-fitted');
});

test('buildSeedMatrix shares canonical quality-row aliases with Viewer and Inspect', async () => {
  const model = { Param_Names: ['x0', 'y0', 'Sigma'] };
  const unicodeSet = {
    label: 'unicode-seed',
    vertices: 2,
    values: ['R^2', 'nR²', 'x0', 'y0', 'Sigma'],
    maps: new Map([
      ['R^2', Float32Array.from([0.1, 0.2])],
      ['nR²', Float32Array.from([0.8, 0.9])],
      ['x0', Float32Array.from([1, 2])],
      ['y0', Float32Array.from([3, 4])],
      ['Sigma', Float32Array.from([1, 1])],
    ]),
  };
  const unicodeMapping = samsrf.autoSeedMapping(model, unicodeSet.values);
  const unicodeSeed = samsrf.buildSeedMatrix(model, unicodeSet, unicodeMapping);
  assert.equal(unicodeSeed.qualityRow, 'nR^2');
  assert.equal(unicodeSeed.values[0], 'nR²');
  assert.ok(Math.abs(unicodeSeed.data[0] - 0.8) < 1e-6);

  const prefSet = {
    label: 'pref-seed',
    vertices: 2,
    values: ['nr2', 'nR^2', 'x0', 'y0', 'Sigma'],
    maps: new Map([
      ['nr2', Float32Array.from([0.1, 0.2])],
      ['nR^2', Float32Array.from([0.7, 0.6])],
      ['x0', Float32Array.from([1, 2])],
      ['y0', Float32Array.from([3, 4])],
      ['Sigma', Float32Array.from([1, 1])],
    ]),
  };
  const prefMapping = samsrf.autoSeedMapping(model, prefSet.values);
  const prefSeed = samsrf.buildSeedMatrix(model, prefSet, prefMapping);
  assert.equal(prefSeed.qualityRow, 'nR^2');
  assert.equal(prefSeed.values[0], 'nR^2');
  assert.ok(Math.abs(prefSeed.data[0] - 0.7) < 1e-6);

  // Prefixed loose seed files using *_nr2.gii / *_r2.gii suffixes normalize to nR^2 / R^2.
  const aliasedFiles = samsrf.exportGiis({
    values: ['R^2', 'nR^2', 'x0', 'y0', 'Sigma'],
    vertices: 2,
    data: Float64Array.of(0.1, 0.2, 0.85, 0.75, 1, 2, 3, 4, 1, 1),
  }, 'lh_Review').map(({ name, bytes }) => ({
    name: name.replace(/_nr\^2\.gii$/i, '_nr2.gii').replace(/_r\^2\.gii$/i, '_r2.gii'),
    bytes,
  }));
  const loadedAliased = await samsrf.readMapSet(aliasedFiles);
  const aliasedMapping = samsrf.autoSeedMapping(model, loadedAliased.values);
  const aliasedSeed = samsrf.buildSeedMatrix(model, loadedAliased, aliasedMapping);
  assert.equal(aliasedSeed.qualityRow, 'nR^2');
  assert.equal(aliasedSeed.values[0], 'nR^2');
  assert.ok(Math.abs(aliasedSeed.data[0] - 0.85) < 1e-5);
});

