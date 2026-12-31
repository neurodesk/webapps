import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  spmHrf,
  getBasisFunctions,
  restIdealFilterSeries,
  detectBoldEvents,
  kneePt,
  getHrfParameters,
  resamplePolyDown,
  resolveParams,
  roundHalfToEven,
  runRsHrfMatrix,
  parseTimeSeriesText,
  parseTemporalMaskText,
} from '../src/rshrf-core.js';
import {
  runNiftiPipeline,
  runTimeSeriesPipeline,
  niftiTrSeconds,
  invertAffine4,
  mmToNativeVoxel,
  escapeTsvLabel,
} from '../src/pipeline.js';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  readNifti,
  readNiftiFrames,
} from '@neurodesk/webapp-components/file-io';

const golden = JSON.parse(readFileSync(new URL('./golden-v180.json', import.meta.url), 'utf8'));

function synthesizeBold({ nobs = 160, tr = 2.0, eventIndices = [12, 34, 58, 82, 108, 132], delay = 6 }) {
  const hrf = spmHrf(tr, [delay, 16, 1, 1, 6, 0, 24], 16);
  const neural = new Float64Array(nobs);
  for (const idx of eventIndices) {
    if (idx < nobs) neural[idx] = 1.0;
  }
  const bold = new Float64Array(nobs);
  for (let t = 0; t < nobs; t++) {
    let acc = 0;
    for (let k = 0; k < hrf.length; k++) {
      if (t - k >= 0) acc += neural[t - k] * hrf[k];
    }
    bold[t] = 1000 + 25 * acc + 0.4 * Math.sin(2 * Math.PI * 0.035 * t * tr);
  }
  return { bold, neural, hrf };
}

function pearson(a, b) {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= a.length;
  mb /= b.length;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  return num / Math.sqrt(da * db);
}

test('matches independent rsHRF v1.8.0 container golden fixtures across all models and edge cases', () => {
  const y1 = new Float64Array(60);
  y1[54] = 1;
  const y2 = new Float64Array(60);
  for (const i of [2, 14, 26, 38, 50]) y2[i] = 1;
  const y3 = Float64Array.from(golden.y3);
  const y5 = Float64Array.from(golden.y5);

  const specs = [
    ['sfir_singular', y1, { TR: 2.0, estimation: 'sFIR', AR_lag: 1 }],
    ['sfir_singular_ar0', y1, { TR: 2.0, estimation: 'sFIR', AR_lag: 0 }],
    ['fir_ar0_singular', y2, { TR: 2.0, estimation: 'FIR', AR_lag: 0, minOnsetSearch: 4, maxOnsetSearch: 4, passbandLow: 0, passbandHigh: 0.25 }],
    ['fourier_tr2', y3, { TR: 2.0, estimation: 'fourier', AR_lag: 1 }],
    ['fourier_tr08', y3, { TR: 0.8, estimation: 'fourier', AR_lag: 1 }],
    ['wiener_task_tr08', y3, { TR: 0.8, estimation: 'canon2dd', wiener: true, deconvMode: 'task' }],
    ['synth_canon2dd', y5, { TR: 2.0, estimation: 'canon2dd' }],
    ['synth_gamma', y5, { TR: 2.0, estimation: 'gamma' }],
    ['synth_sFIR', y5, { TR: 2.0, estimation: 'sFIR' }],
    ['synth_FIR', y5, { TR: 2.0, estimation: 'FIR' }],
    ['synth_fourier', y5, { TR: 2.0, estimation: 'fourier' }],
    ['synth_hanning', y5, { TR: 2.0, estimation: 'hanning' }],
    ['synth_wiener_rest', y5, { TR: 2.0, estimation: 'canon2dd', wiener: true, deconvMode: 'rest' }],
  ];

  for (const [name, y, params] of specs) {
    const ref = golden.cases[name];
    const res = runRsHrfMatrix({ seriesByVoxel: y, nobs: y.length, nActive: 1, params });
    assert.equal(res.bestLags[0], ref.lag, `${name}: lag mismatch`);
    assert.deepEqual(Array.from(res.eventsByVoxel[0]), ref.events, `${name}: event indices mismatch`);
    assert.equal(res.hrfLen, ref.hrfLen, `${name}: HRF length mismatch`);
    assert.ok(Math.abs(res.height[0] - ref.para[0]) < 1e-5, `${name}: height ${res.height[0]} vs ${ref.para[0]}`);
    assert.ok(Math.abs(res.timeToPeak[0] - ref.para[1]) < 1e-5, `${name}: T2P ${res.timeToPeak[0]} vs ${ref.para[1]}`);
    assert.ok(Math.abs(res.fwhm[0] - ref.para[2]) < 1e-5, `${name}: FWHM ${res.fwhm[0]} vs ${ref.para[2]}`);
    for (let i = 0; i < ref.hrfFirst6.length; i++) {
      assert.ok(Math.abs(res.hrfCurves[i] - ref.hrfFirst6[i]) < 1e-5, `${name}: hrf[${i}] mismatch`);
    }
    const sampleIdx = [0, 10, 25, 40, y.length - 1];
    for (let k = 0; k < sampleIdx.length; k++) {
      assert.ok(
        Math.abs(res.boldDeconv[sampleIdx[k]] - ref.deconvSample[k]) < 1e-5,
        `${name}: deconv[${sampleIdx[k]}] mismatch`,
      );
    }
  }
});

test('SPM canonical HRF, orthogonal basis sets, and NumPy ties-to-even rounding match reference', () => {
  const h = spmHrf(0.5, [6, 16, 1, 1, 6, 0, 24], 16);
  let sum = 0;
  let peakIdx = 0;
  for (let i = 0; i < h.length; i++) {
    sum += h[i];
    if (h[i] > h[peakIdx]) peakIdx = i;
  }
  assert.ok(Math.abs(sum - 1) < 1e-12);
  assert.ok(peakIdx * 0.5 >= 4.5 && peakIdx * 0.5 <= 6.0);

  for (const estimation of ['canon2dd', 'gamma', 'fourier', 'hanning']) {
    const para = resolveParams({ TR: 2.0, estimation, order: 3, TD_DD: 2, T: 3, len: 24 });
    const bf = getBasisFunctions(para);
    const expectedCols = estimation === 'canon2dd' || estimation === 'gamma' ? 3 : 7;
    assert.equal(bf.length, expectedCols);
    for (let i = 0; i < bf.length; i++) {
      for (let j = i + 1; j < bf.length; j++) {
        let dot = 0;
        for (let r = 0; r < bf[i].length; r++) dot += bf[i][r] * bf[j][r];
        assert.ok(Math.abs(dot) < 1e-10);
      }
    }
  }

  assert.equal(roundHalfToEven(2.5), 2);
  assert.equal(roundHalfToEven(3.5), 4);
  assert.equal(roundHalfToEven(4.5), 4);
  assert.equal(roundHalfToEven(2.0 / 0.8), 2);
});

test('ideal reflection-padded band-pass filter preserves 0.04 Hz and attenuates 0.20 Hz', () => {
  const n = 200;
  const tr = 2.0;
  const inBand = new Float64Array(n);
  const outBand = new Float64Array(n);
  const mixed = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    inBand[t] = Math.sin(2 * Math.PI * 0.04 * t * tr);
    outBand[t] = Math.sin(2 * Math.PI * 0.20 * t * tr);
    mixed[t] = inBand[t] + outBand[t];
  }
  const filtered = new Float64Array(n);
  const re = new Float64Array(2 * n);
  const im = new Float64Array(2 * n);
  restIdealFilterSeries(mixed, filtered, tr, 0.01, 0.08, re, im);

  assert.ok(pearson(filtered, inBand) > 0.99);
  assert.ok(Math.abs(pearson(filtered, outBand)) < 0.05);
});

test('point-process event detection locates peaks, respects temporal masks, and validates parameters', () => {
  const n = 60;
  const sig = new Float64Array(n);
  sig[10] = 4.0;
  sig[25] = 3.5;
  sig[40] = 4.2;
  assert.deepEqual(Array.from(detectBoldEvents(sig, 1.0, 1)), [10, 25, 40]);

  const mask = new Uint8Array(n).fill(1);
  mask[25] = 0;
  assert.deepEqual(Array.from(detectBoldEvents(sig, 1.0, 1, mask)), [10, 40]);

  // Parameter validation catches degenerate FIR taps, fractional AR lags, short series, and empty passbands.
  assert.throws(() => resolveParams({ TR: 6, len: 10, passbandHigh: 0.08, estimation: 'sFIR' }), /at least 2 time bins/);
  assert.throws(() => resolveParams({ TR: 2, AR_lag: 1.5 }), /integer/);
  assert.throws(() => resolveParams({ TR: 2, AR_lag: 5, estimation: 'canon2dd' }, 8), /Too few timepoints/);
  assert.throws(() => resolveParams({ TR: 2, passbandLow: 0.30, passbandHigh: 0.40 }, 60), /below Nyquist/);

  // Zero-event voxel yields -1 onset lag sentinel rather than spurious lag.
  const quiet = new Float64Array(60);
  for (let i = 0; i < 60; i++) quiet[i] = Math.sin(i * 0.25);
  const zeroRes = runRsHrfMatrix({ seriesByVoxel: quiet, nobs: 60, nActive: 1, params: { TR: 2.0, thr: 9.0 } });
  assert.equal(zeroRes.eventCount[0], 0);
  assert.equal(zeroRes.bestLags[0], -1);
});

test('kneePt, getHrfParameters, resamplePolyDown, and flipped-affine mmToNativeVoxel work accurately', () => {
  assert.equal(kneePt(Float64Array.from([1.0, 0.65, 0.35, 0.14, 0.12, 0.11, 0.105])), 3);
  const dt = 2 / 3;
  const hrf = spmHrf(dt, [6, 16, 1, 1, 6, 0, 24], 3);
  const [height, t2p, fwhm] = getHrfParameters(hrf, dt);
  assert.ok(height > 0.08 && t2p >= 4.5 && t2p <= 6.5 && fwhm >= 3.5 && fwhm <= 7.0);
  assert.equal(resamplePolyDown(hrf, 3).length, Math.ceil(hrf.length / 3));

  // Reversed-X affine matching motor-bold.nii.gz geometry: native (10, 34, 22) vs (40, 34, 22).
  const flippedAffine = [
    [-2.77632, 0, 0, 70.0],
    [0, 2.77632, 0, -90.0],
    [0, 0, 2.8, -60.0],
    [0, 0, 0, 1],
  ];
  const inv = invertAffine4(flippedAffine);
  const nativeA = [10, 34, 22];
  const nativeB = [40, 34, 22];
  const mmA = [
    flippedAffine[0][0] * nativeA[0] + flippedAffine[0][3],
    flippedAffine[1][1] * nativeA[1] + flippedAffine[1][3],
    flippedAffine[2][2] * nativeA[2] + flippedAffine[2][3],
  ];
  const mmB = [
    flippedAffine[0][0] * nativeB[0] + flippedAffine[0][3],
    flippedAffine[1][1] * nativeB[1] + flippedAffine[1][3],
    flippedAffine[2][2] * nativeB[2] + flippedAffine[2][3],
  ];
  assert.deepEqual(mmToNativeVoxel(mmA, inv, [51, 68, 46]), nativeA);
  assert.deepEqual(mmToNativeVoxel(mmB, inv, [51, 68, 46]), nativeB);
  assert.equal(mmToNativeVoxel([999, 0, 0], inv, [51, 68, 46]), null);
});

test('NIfTI pipeline handles temporal units (ms/us -> s), enforces grid alignment, and rejects extra dimensions', async () => {
  const dims3 = [4, 4, 3];
  const nobs = 90;
  const spatial = dims3[0] * dims3[1] * dims3[2];
  const boldData = new Float32Array(spatial * nobs);
  const maskData = new Uint8Array(spatial);

  const s1 = synthesizeBold({ nobs, tr: 2.0, eventIndices: [10, 28, 46, 64, 78] });
  const activeIdxs = [5, 10, 21, 22, 30];
  for (const idx of activeIdxs) {
    maskData[idx] = 1;
    for (let t = 0; t < nobs; t++) boldData[t * spatial + idx] = s1.bold[t];
  }
  for (let t = 0; t < nobs; t++) boldData[t * spatial + 1] = s1.bold[t];

  // Build BOLD header with TR stored in milliseconds (2000 ms, xyzt_units = 2 | 16 = 18)
  // plus non-zero slice_duration (50 ms) and toffset (1000 ms) that must convert to seconds.
  const baseHdr = createNiftiHeaderFromVolume({
    hdr: {
      dims: [4, dims3[0], dims3[1], dims3[2], nobs, 1, 1, 1],
      pixDims: [1, 3, 3, 3, 2000, 1, 1, 1],
      affine: [
        [-3, 0, 0, 12],
        [0, 3, 0, -6],
        [0, 0, 3, -4],
        [0, 0, 0, 1],
      ],
    },
  });
  const baseView = new DataView(baseHdr);
  baseView.setUint8(123, 2 | 16); // mm + msec
  baseView.setFloat32(132, 50, true); // slice_duration = 50 ms
  baseView.setFloat32(136, 1000, true); // toffset = 1000 ms
  assert.equal(niftiTrSeconds({ pixDims: [1, 3, 3, 3, 2000], xyztUnits: 18 }), 2.0);
  assert.equal(niftiTrSeconds({ pixDims: [1, 3, 3, 3, 2000000], xyztUnits: 2 | 24 }), 2.0);

  const boldBuf = createNiftiFromData(boldData, baseHdr, { dims: [...dims3, nobs], clampCalMax: false });
  const maskBuf = createNiftiFromData(maskData, baseHdr, { dims: dims3, clampCalMax: false });

  const res = await runNiftiPipeline({
    boldBuffer: boldBuf,
    boldName: 'sub-01_task-rest_bold.nii',
    maskBuffer: maskBuf,
    params: { estimation: 'canon2dd' }, // TR omitted -> must read 2000 ms as 2.0 s
  });

  assert.equal(res.params.TR, 2.0);
  assert.equal(res.nActive, activeIdxs.length);
  const t2pImg = await readNifti(res.files.t2p.buffer, Float32Array);
  assert.equal(t2pImg.data[1], 0);
  assert.equal(t2pImg.header.xyztUnits & 0x38, 0, '3D map clears temporal unit bits');
  const t2pView = new DataView(res.files.t2p.buffer);
  assert.equal(t2pView.getFloat32(132, true), 0, '3D map clears slice_duration');
  assert.equal(t2pView.getFloat32(136, true), 0, '3D map clears toffset');

  const deconvImg = readNiftiFrames(res.files.deconv.buffer, Float32Array);
  assert.equal(deconvImg.frames, nobs);
  assert.equal(deconvImg.header.pixDims[4], 2.0);
  assert.equal(deconvImg.header.xyztUnits & 0x38, 8, '4D deconv explicitly encodes seconds');
  assert.equal(deconvImg.header.xyztUnits & 0x07, 2, 'Spatial unit mm preserved');
  const deconvView = new DataView(res.files.deconv.buffer);
  assert.ok(Math.abs(deconvView.getFloat32(132, true) - 0.05) < 1e-6, '4D deconv converts slice_duration ms -> s');
  assert.ok(Math.abs(deconvView.getFloat32(136, true) - 1.0) < 1e-6, '4D deconv converts toffset ms -> s');

  // Spatial-unit mismatch (metre-coded mask vs millimetre-coded BOLD with identical numeric affine) must be rejected.
  const meterMaskHdr = baseHdr.slice(0);
  new DataView(meterMaskHdr).setUint8(123, 1); // NIFTI_UNITS_METER
  const meterMask = createNiftiFromData(maskData, meterMaskHdr, { dims: dims3, clampCalMax: false });
  await assert.rejects(
    () => runNiftiPipeline({ boldBuffer: boldBuf, maskBuffer: meterMask, params: { TR: 2.0 } }),
    /does not align/,
  );

  // Shifted mask with same 3D dims must be rejected via sameVoxelGrid.
  const shiftedHdr = createNiftiHeaderFromVolume({
    hdr: {
      dims: [3, dims3[0], dims3[1], dims3[2], 1, 1, 1, 1],
      pixDims: [1, 3, 3, 3, 1, 1, 1, 1],
      affine: [
        [3, 0, 0, 50],
        [0, 3, 0, 50],
        [0, 0, 3, 50],
        [0, 0, 0, 1],
      ],
    },
  });
  const shiftedMask = createNiftiFromData(maskData, shiftedHdr, { dims: dims3, clampCalMax: false });
  await assert.rejects(
    () => runNiftiPipeline({ boldBuffer: boldBuf, maskBuffer: shiftedMask, params: { TR: 2.0 } }),
    /does not align/,
  );

  // 4D mask must be rejected.
  const mask4d = createNiftiFromData(new Uint8Array(spatial * 2).fill(1), baseHdr, { dims: [...dims3, 2], clampCalMax: false });
  await assert.rejects(
    () => runNiftiPipeline({ boldBuffer: boldBuf, maskBuffer: mask4d, params: { TR: 2.0 } }),
    /single 3D volume/,
  );
});

test('CSV/TSV parser preserves empty cells, detects constant 0.1 columns, and escapes spreadsheet formulas', () => {
  // Constant 0.1 repeated 100 times must be excluded (zero floating-point false positive).
  const rows = ['"Motor, L",=SUM(A1),Const01'];
  const s = synthesizeBold({ nobs: 100, tr: 2.0, eventIndices: [10, 30, 50, 70, 88] });
  for (let t = 0; t < 100; t++) {
    rows.push(`${s.bold[t].toFixed(5)},${(s.bold[t] * 1.1).toFixed(5)},0.1`);
  }
  const parsed = parseTimeSeriesText(rows.join('\n'));
  assert.deepEqual(parsed.labels, ['Motor, L', '=SUM(A1)', 'Const01']);
  assert.deepEqual(Array.from(parsed.activeCols), [0, 1]);

  const tsRes = runTimeSeriesPipeline({ text: rows.join('\n'), params: { TR: 2.0, estimation: 'canon2dd' } });
  assert.ok(tsRes.files.parameters.text.includes("'=SUM(A1)\t"), 'Formula label escaped in downloaded TSV');
  assert.equal(escapeTsvLabel('+cmd|foo'), "'+cmd|foo");
  assert.equal(escapeTsvLabel('"=1+1"'), '\'"=1+1"', 'Quoted formula label starts with apostrophe');

  // Empty fields, interior empty tab rows, first numeric row with missing cell, and ragged widths must throw.
  assert.throws(() => parseTimeSeriesText('A,,B\n1,2,3\n1,2,3\n1,2,3\n1,2,3\n'), /Missing value|columns|constant/i);
  assert.throws(() => parseTimeSeriesText('A,B\n1,2\n1,2,3\n1,2\n1,2\n'), /expected 2/);
  assert.throws(() => parseTimeSeriesText('A,B\n1,\n2,3\n4,5\n6,7\n'), /Missing value/);
  assert.throws(() => parseTimeSeriesText('1.0\t\t3.0\n2.0\t2.0\t4.0\n3.0\t3.0\t5.0\n4.0\t4.0\t6.0\n'), /Missing value in row 1/);
  assert.throws(() => parseTimeSeriesText('A\tB\n1\t2\n\t\n3\t4\n5\t6\n'), /Missing value/);

  // Passband validation rejects DC-only bands and finite low-pass above Nyquist.
  assert.throws(() => resolveParams({ TR: 2.0, passbandLow: 0, passbandHigh: 0.01 }, 20), /zero non-DC frequency bins/);
  assert.throws(() => resolveParams({ TR: 2.0, passbandLow: 0.01, passbandHigh: 0.3 }, 60), /exceed Nyquist/);

  // Fourier AR(5) and Fourier order 8 parity against container golden signals (y5, y3).
  const fAr5 = runRsHrfMatrix({
    seriesByVoxel: Float64Array.from(golden.y5),
    nobs: golden.y5.length,
    nActive: 1,
    params: { estimation: 'fourier', TR: 0.8, AR_lag: 5, order: 3, len: 24, minOnsetSearch: 4, maxOnsetSearch: 8, thr: 1.0, T: 3, T0: 1, localK: 2 },
  });
  assert.equal(fAr5.bestLags[0], 29);
  assert.ok(Math.abs(fAr5.height[0] - 1.0118424869) < 1e-4);
  assert.ok(Math.abs(fAr5.timeToPeak[0] - 8.8) < 1e-4);
  assert.ok(Math.abs(fAr5.fwhm[0] - 5.6) < 1e-4);

  const fOrd8 = runRsHrfMatrix({
    seriesByVoxel: Float64Array.from(golden.y3),
    nobs: golden.y3.length,
    nActive: 1,
    params: { estimation: 'fourier', TR: 2.0, AR_lag: 1, order: 8, len: 24, minOnsetSearch: 4, maxOnsetSearch: 8, thr: 1.0, T: 3, T0: 1, localK: 1 },
  });
  assert.equal(fOrd8.bestLags[0], 8);

  const fY3Ar5 = runRsHrfMatrix({
    seriesByVoxel: Float64Array.from(golden.y3),
    nobs: golden.y3.length,
    nActive: 1,
    params: { estimation: 'fourier', TR: 0.8, AR_lag: 5, order: 3, len: 24, minOnsetSearch: 4, maxOnsetSearch: 8, thr: 1.0, T: 3, T0: 1, localK: 1 },
  });
  assert.equal(fY3Ar5.bestLags[0], 29);
  assert.ok(Math.abs(fY3Ar5.height[0] - 0.0346598258) < 1e-4);
  assert.ok(Math.abs(fY3Ar5.timeToPeak[0] - 10.1333333) < 1e-4);
  assert.ok(Math.abs(fY3Ar5.fwhm[0] - 9.0666667) < 1e-4);

  assert.deepEqual(Array.from(parseTemporalMaskText('1 0 1,1;0 1')), [1, 0, 1, 1, 0, 1]);
  assert.throws(() => parseTemporalMaskText('1 2 0'), /Invalid character/);
});
