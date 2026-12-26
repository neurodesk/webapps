import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  OFFLINE_EXPLORER_SCRIPT,
  OFFLINE_EXPLORER_SCRIPT_SHA256,
  PHANTOMS,
  RAYLEIGH_CORRECTION_FACTOR,
  UPSTREAM_COMMIT,
  buildDwiForegroundMask,
  buildLongitudinalCsv,
  buildLongitudinalTrend,
  buildMriRigidArgs,
  buildPetMovingMask,
  buildPetRigidArgs,
  buildQaReportJson,
  buildRelaxometryCsv,
  buildSessionComparison,
  buildSessionPlan,
  buildSnrCnrCsv,
  buildStandaloneHtmlReport,
  buildTemperatureCsv,
  buildVendorCompareCsv,
  buildVendorComparison,
  buildVialLabelColormap,
  buildVialStatsCsv,
  checkDwiGradients,
  classifyDwiShells,
  classifySeries,
  combineVialMasks,
  computeB0DiffSnr,
  computeErrorBounds,
  computeSnrCnr,
  computeTemplateSimilarity,
  decodeNifti,
  decodeNiftiHeader,
  detectAdcUnit,
  estimatePhantomTemperatures,
  estimateTemperature,
  extract3dVolume,
  extractPerFrameTimesMs,
  extractVialStats,
  fitDiffusionTensorVolume,
  fitT1InversionRecovery,
  fitT2SpinEcho,
  getDiffusionFormulations,
  getPhantomSpec,
  gzipBytes,
  invRecModel,
  loadCalibrationReference,
  monoExpModel,
  padSingleSliceVolume,
  parseBvals,
  parseBvecs,
  parsePerFrameTimesMs,
  parsePhantomKitReportDocument,
  regridLabelsNearest,
  renderCalibrationCurvesSvg,
  renderLongitudinalSvg,
  renderRelaxometryCurveSvg,
  renderSeriesLineSvg,
  renderSessionCompareSvg,
  renderVendorComparisonSvg,
  renderVialComparisonSvg,
  runJsAnalytics,
  writeFloat32Nifti,
  writeUint8Nifti,
} from '../src/index.js';

function makeHeader(dims, pixdim = [1, 2, 2, 2], origin = [0, 0, 0]) {
  return {
    dims: [dims[0], dims[1], dims[2], dims[3] || 1],
    pixdim: [1, pixdim[1], pixdim[2], pixdim[3], 1],
    sformCode: 1,
    affine: [
      pixdim[1], 0, 0, origin[0],
      0, pixdim[2], 0, origin[1],
      0, 0, pixdim[3], origin[2],
      0, 0, 0, 1,
    ],
  };
}

test('phantom specs and colormaps cover 120E, SPIRIT, and PET with transparent background', () => {
  for (const id of ['120E', 'SPIRIT', 'PET']) {
    const spec = getPhantomSpec(id);
    assert.equal(spec.id, id);
    assert.ok(spec.templateUrl.startsWith('https://huggingface.co/datasets/neurodeskorg/webapps/resolve/'));
    const cmap = buildVialLabelColormap(id);
    assert.equal(cmap.I[0], 0);
    assert.equal(cmap.A[0], 0);
    assert.equal(cmap.I.length, spec.vials.length + 1);
    assert.equal(cmap.labels.length, spec.vials.length + 1);
  }
  assert.throws(() => getPhantomSpec('UNKNOWN'), /Unknown phantom/);
});

test('calibration references load temperature-dependent values for SPIRIT and 120E', () => {
  const spiritAdc = loadCalibrationReference('SPIRIT', 'ADC');
  assert.deepEqual(spiritAdc.vials, ['E', 'F', 'G', 'H', 'I', 'J', 'K', 'L']);
  assert.equal(spiritAdc.defaultTemp, '20');
  assert.ok(spiritAdc.valuesByTemp['20'].E > 1.5);

  const spiritT1 = loadCalibrationReference('SPIRIT', 'T1');
  assert.equal(spiritT1.defaultTemp, '20');
  assert.ok(spiritT1.valuesByTemp['20'].S > 2000);
  assert.equal(spiritT1.valuesByTemp['20'].E, undefined, 'PVP ADC vials must not leak into MnCl2 T1 reference');

  const gsp120T2 = loadCalibrationReference('120E', 'T2');
  assert.equal(gsp120T2.vials.length, 24);
  assert.equal(loadCalibrationReference('PET', 'T1'), null);
});

test('session classifier prefers dcm2niix sidecar TI/TE over filename regex and flags ambiguity', () => {
  const irFromSidecar = classifySeries('scan_001.nii.gz', { InversionTime: 0.5, SeriesDescription: 'se_ir' });
  assert.equal(irFromSidecar.role, 'ir');
  assert.equal(irFromSidecar.paramMs, 500);
  assert.equal(irFromSidecar.paramSource, 'sidecar');
  assert.equal(irFromSidecar.ambiguous, false);

  const teFromName = classifySeries('t2_se_TE_80_34.nii.gz');
  assert.equal(teFromName.role, 'te');
  assert.equal(teFromName.paramMs, 80);
  assert.equal(teFromName.paramSource, 'filename');

  const adc = classifySeries('dwi_ADC_map.nii.gz');
  assert.equal(adc.role, 'adc');

  // Quantitative parametric T1/T2 maps classify as vendor comparison maps, NOT IR/TE acquisitions.
  assert.equal(classifySeries('vendor_T1_map_001.nii.gz').role, 'vendor_t1');
  assert.equal(classifySeries('vendor_T2_map_002.nii.gz').role, 'vendor_t2');
  assert.equal(classifySeries('vendor_ADC_map.nii.gz').role, 'vendor_adc');
  assert.equal(classifySeries('dti_FA.nii.gz').role, 'fa');
  assert.equal(classifySeries('T1_VFA_FA_5.nii.gz').role, 'reference');
  assert.equal(classifySeries('ep2d_diff.nii.gz', null, 'SPIRIT', { bvals: [0, 0, 1000, 1000] }).role, 'dwi');

  // SeriesDescription supplies TI/TE when filename lacks timing tokens.
  const fromDesc = classifySeries('series_007.nii.gz', { SeriesDescription: 'SE_IR_TI_750' });
  assert.equal(fromDesc.role, 'ir');
  assert.equal(fromDesc.paramMs, 750);
  assert.equal(fromDesc.ambiguous, false);

  // Session containing only 3 IR series must preserve all 3 as 'ir' while selecting one as reference.
  const irOnlyPlan = buildSessionPlan([
    { name: 'TI100.nii.gz' },
    { name: 'TI300.nii.gz' },
    { name: 'TI600.nii.gz' },
  ], 'SPIRIT');
  assert.equal(irOnlyPlan.irSeries.length, 3);
  assert.ok(irOnlyPlan.reference && irOnlyPlan.reference.isReference);

  const plan = buildSessionPlan([
    { name: 't2_se_TE_120.nii.gz' },
    { name: 't2_se_TE_40.nii.gz' },
    { name: 'MPRAGE_T1.nii.gz' },
    { name: 'se_ir_2000.nii.gz' },
    { name: 'se_ir_100.nii.gz' },
  ], 'SPIRIT');
  assert.equal(plan.reference.name, 'MPRAGE_T1.nii.gz');
  assert.deepEqual(plan.teSeries.map((s) => s.paramMs), [40, 120]);
  assert.deepEqual(plan.irSeries.map((s) => s.paramMs), [100, 2000]);
});

test('NIfTI combine, asymmetric oblique regridding, 4D extraction, single-slice pad, and PET mask', async () => {
  const header = makeHeader([8, 8, 6], [1, 2, 2, 2], [10, 20, 30]);
  const nvox = 8 * 8 * 6;
  const maskA = new Uint8Array(nvox);
  const maskB = new Uint8Array(nvox);
  // Place asymmetric vials A at (1,1,1) and B at (6,5,4) so swaps are impossible to miss.
  maskA[1 + 1 * 8 + 1 * 64] = 1;
  maskA[2 + 1 * 8 + 1 * 64] = 1;
  maskB[6 + 5 * 8 + 4 * 64] = 1;
  maskB[6 + 5 * 8 + 3 * 64] = 1;

  const combined = await combineVialMasks([
    { vial: 'A', bytes: await gzipBytes(writeUint8Nifti(header, maskA, 1)) },
    { vial: 'B', bytes: writeUint8Nifti(header, maskB, 1) },
  ]);
  assert.equal(combined.counts.A, 2);
  assert.equal(combined.counts.B, 2);

  // Target grid shifted by +2 mm in X (one voxel), so A shifts from i=1..2 to i=0..1 and B shifts to i=5.
  const shiftedHeader = makeHeader([8, 8, 6], [1, 2, 2, 2], [12, 20, 30]);
  const decodedLabels = await decodeNifti(combined.niftiBytes);
  const regridded = regridLabelsNearest(decodedLabels, shiftedHeader);
  assert.equal(regridded[0 + 1 * 8 + 1 * 64], 1);
  assert.equal(regridded[1 + 1 * 8 + 1 * 64], 1);
  assert.equal(regridded[5 + 5 * 8 + 4 * 64], 2);
  assert.equal(regridded[6 + 5 * 8 + 4 * 64], 0);

  // Per-vial ROI stats including sample std (ddof=1), median, MAD, and SNR.
  const imgData = new Float32Array(nvox);
  imgData[0 + 1 * 8 + 1 * 64] = 100;
  imgData[1 + 1 * 8 + 1 * 64] = 120;
  imgData[5 + 5 * 8 + 4 * 64] = 2;
  imgData[5 + 5 * 8 + 3 * 64] = 6;
  const decodedImg = await decodeNifti(writeFloat32Nifti(shiftedHeader, imgData));
  const stats = extractVialStats(decodedImg, regridded, ['A', 'Noise']);
  assert.equal(stats[0].count, 2);
  assert.equal(stats[0].mean, 110);
  assert.ok(Math.abs(stats[0].std - Math.sqrt(200)) < 1e-6);
  assert.equal(stats[1].mean, 4);
  assert.ok(Math.abs(stats[0].snr - 110 / Math.sqrt(8)) < 1e-6);
  assert.equal(stats[1].snr, null, 'Noise ROI must omit self-SNR');

  // Singleton ROI reports unavailable (NaN) sample SD, matching MRtrix3 mrstats.
  const singleLabel = new Uint8Array(nvox);
  singleLabel[0] = 1;
  const singleStats = extractVialStats(decodedImg, singleLabel, ['A']);
  assert.equal(singleStats[0].count, 1);
  assert.ok(Number.isNaN(singleStats[0].std));

  // NIfTI-1 spec: scl_slope == 0 must ignore scl_inter too.
  const rawZeroSlope = writeFloat32Nifti(header, new Float32Array(nvox).fill(4));
  const rawView = new DataView(rawZeroSlope.buffer, rawZeroSlope.byteOffset);
  rawView.setFloat32(112, 0, true);
  rawView.setFloat32(116, 33, true);
  const decodedZeroSlope = await decodeNifti(rawZeroSlope);
  assert.equal(decodedZeroSlope.data[0], 4, 'scl_slope=0 must not apply scl_inter');

  // Non-mm spatial units (xyzt_units = 1 meters) normalize to mm.
  const meterNii = writeFloat32Nifti(makeHeader([4, 4, 4], [1, 0.002, 0.002, 0.002], [0.01, 0, 0]), new Float32Array(64).fill(1));
  meterNii[123] = 1; // meters
  const meterHeader = decodeNiftiHeader(meterNii);
  assert.ok(Math.abs(meterHeader.affine[0] - 2) < 1e-5);
  assert.ok(Math.abs(meterHeader.affine[3] - 10) < 1e-5);

  // Single-slice padding expands z=1 to z=3 and clears stale qform_code so ITK and JS agree.
  const singleHeader = makeHeader([4, 4, 1], [1, 2, 2, 5], [0, 0, 20]);
  const singleRaw = writeFloat32Nifti(singleHeader, new Float32Array(16).fill(5));
  new DataView(singleRaw.buffer).setInt16(252, 1, true);
  new DataView(singleRaw.buffer).setFloat32(276, 20, true);
  const singleDecoded = await decodeNifti(singleRaw);
  const padded = padSingleSliceVolume(singleDecoded);
  assert.equal(padded.padded, true);
  const paddedHeader = decodeNiftiHeader(padded.niftiBytes);
  assert.deepEqual(paddedHeader.dims.slice(0, 3), [4, 4, 3]);
  assert.equal(paddedHeader.qformCode, 0, 'Padded NIfTI must clear stale qform_code');
  assert.equal(paddedHeader.affine[11], 15, 'Padded sform z-origin shifts by one slice thickness');

  // 4D extraction extracts requested volume index cleanly.
  const h4d = makeHeader([2, 2, 2, 2]);
  const d4d = new Float32Array(16);
  d4d.fill(10, 0, 8);
  d4d.fill(25, 8, 16);
  const vol1 = await decodeNifti(extract3dVolume(await decodeNifti(writeFloat32Nifti(h4d, d4d, [2, 2, 2, 2])), 1));
  assert.equal(vol1.data[0], 25);

  // PET foreground mask normalizes by max and thresholds > 0.15.
  const petData = new Float32Array(nvox);
  petData[0] = 100;
  petData[1] = 20;
  petData[2] = 10;
  const petMask = buildPetMovingMask(await decodeNifti(writeFloat32Nifti(header, petData)), 0.15);
  assert.equal(petMask.maxVal, 100);
  assert.equal(petMask.maskVoxels, 2);
});

test('T1 IR and T2 MESE curve fits recover synthetic parameters and report failed fits cleanly', () => {
  const tis = [50, 150, 300, 600, 1000, 1500, 2500, 4000];
  const t1True = 950;
  const s0True = 1200;
  const irMeans = tis.map((ti) => invRecModel(ti, s0True, t1True));
  const t1Fits = fitT1InversionRecovery(tis, [
    { vial: 'A', means: irMeans },
    { vial: 'BAD', means: [NaN, 1, 2, 3, 4, 5, 6, 7] },
  ]);
  assert.equal(t1Fits[0].status, 'ok');
  assert.ok(Math.abs(t1Fits[0].T1_ms - t1True) < 1.0, `Expected T1 ~950, got ${t1Fits[0].T1_ms}`);
  assert.ok(t1Fits[0].R2 > 0.9999);
  assert.equal(t1Fits[1].status, 'failed');

  const tes = [15, 30, 60, 90, 120, 180, 240];
  const t2True = 82;
  const teMeans = tes.map((te) => monoExpModel(te, 1000, t2True));
  const t2Fits = fitT2SpinEcho(tes, [{ vial: 'A', means: teMeans }]);
  assert.equal(t2Fits[0].status, 'ok');
  assert.ok(Math.abs(t2Fits[0].T2_ms - t2True) < 0.2, `Expected T2 ~82, got ${t2Fits[0].T2_ms}`);
  assert.ok(t2Fits[0].R2 > 0.9999);

  // Unidentifiable cases: duplicate acquisition times, null values, and flat/all-zero signal MUST fail.
  const dupTe = fitT2SpinEcho([20, 20], [{ vial: 'DUP', means: [500, 480] }]);
  assert.equal(dupTe[0].status, 'failed');
  const nullTe = fitT2SpinEcho([20, 60], [{ vial: 'NULL', means: [500, null] }]);
  assert.equal(nullTe[0].status, 'failed');
  const zeroTe = fitT2SpinEcho([20, 60, 120], [{ vial: 'ZERO', means: [0, 0, 0] }]);
  assert.equal(zeroTe[0].status, 'failed');
  const flatIr = fitT1InversionRecovery([100, 500, 1500], [{ vial: 'FLAT', means: [42, 42, 42] }]);
  assert.equal(flatIr[0].status, 'failed');
  // Valid 2-echo T2 (dof=0) returns identifiable point estimate with null SE/CI (matching Python).
  const twoEcho = fitT2SpinEcho([20, 50], [{ vial: 'TWO', means: [100, 50] }]);
  assert.equal(twoEcho[0].status, 'ok');
  assert.ok(Math.abs(twoEcho[0].T2_ms - 30 / Math.LN2) < 0.1);
  assert.equal(twoEcho[0].T2_se_ms, null);
});

test('ADC temperature calibration inverts PVP calibration curves across mm^2/s, 10^-3, and vendor 10^-6 mm^2/s units', () => {
  // 5% PVP at 20 °C has D_val = 1.817 (×10⁻³ mm²/s)
  const est = estimateTemperature('5% Aqueous PVP NiCl2', 0.001817, { vial: 'E' });
  assert.equal(est.status, 'ok');
  assert.ok(Math.abs(est.temperature - 20) < 0.2, `Expected ~20°C, got ${est.temperature}`);
  assert.ok(est.temp_unc > 0 && est.temp_unc < 2);

  // Siemens / vendor DICOM ADC maps are in 10^-6 mm^2/s (~1817).
  assert.equal(detectAdcUnit([1817, 1616]).unit, '10^-6 mm^2/s');
  const vendorBatch = estimatePhantomTemperatures('SPIRIT', [
    { vial: 'E', mean: 1817 },
    { vial: 'F', mean: 1616 },
  ]);
  assert.equal(vendorBatch.detectedUnit, '10^-6 mm^2/s');
  assert.equal(vendorBatch.consensus.nVials, 2);
  assert.ok(Math.abs(vendorBatch.consensus.weightedMeanC - 20) < 0.5);

  const outOfRange = estimateTemperature('5% Aqueous PVP NiCl2', 9.5, { vial: 'E' });
  assert.equal(outOfRange.status, 'out-of-range');

  const batch = estimatePhantomTemperatures('SPIRIT', [
    { vial: 'E', mean: 0.001817 },
    { vial: 'F', mean: 0.001616 },
  ]);
  assert.equal(batch.detectedUnit, 'mm^2/s');
  assert.equal(batch.consensus.nVials, 2);
  assert.ok(Math.abs(batch.consensus.weightedMeanC - 20) < 0.5);
});

test('registration args, SVG charts, and CSV/JSON exports emit valid provenance and zero colour literals', () => {
  const mriArgs = buildMriRigidArgs({ fixedPath: '/f.nii', movingPath: '/m.nii', prefix: '/p-', outPath: '/o.nii' });
  assert.ok(mriArgs.includes('Rigid[0.1]'));
  assert.ok(mriArgs.includes('--float'));
  assert.ok(mriArgs.includes('42'));

  const petArgs = buildPetRigidArgs({
    fixedPath: '/f.nii',
    movingPath: '/m.nii',
    fixedMaskPath: '/fm.nii',
    movingMaskPath: '/mm.nii',
    prefix: '/p-',
    outPath: '/o.nii',
  });
  assert.ok(petArgs.includes('-x'));
  assert.ok(petArgs.includes('[/fm.nii,/mm.nii]'));
  assert.ok(petArgs.includes('[1000x500x250x100,1e-6,10]'));
  assert.ok(petArgs.includes('-u') && petArgs[petArgs.indexOf('-u') + 1] === '1');

  const svgBar = renderVialComparisonSvg({
    rows: [{ vial: 'A', value: 100, std: 5 }, { vial: 'B', value: 200, std: 8 }],
    referenceByVial: { A: 105, B: 195 },
    yLabel: 'T2 (ms)',
  });
  assert.ok(svgBar.startsWith('<svg'));
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(svgBar), 'SVG charts must use CSS tokens, not colour literals');

  const analytics = runJsAnalytics({
    phantom: 'SPIRIT',
    te: { times: [20, 40, 80, 160], vials: [{ vial: 'A', means: [20, 40, 80, 160].map((t) => monoExpModel(t, 500, 60)) }] },
  });
  const svgCurve = renderRelaxometryCurveSvg(analytics.t2Fits[0], { metric: 'T2' });
  assert.ok(svgCurve.includes('Vial A'));

  const csv = buildVialStatsCsv([{ name: 'T1', role: 'reference', rows: [{ vial: 'A', count: 10, mean: 100, std: 5 }] }]);
  assert.ok(csv.includes('vial,formulation,count,mean'));
  const relCsv = buildRelaxometryCsv(analytics.t2Fits, 'T2', { A: 60 });
  assert.ok(relCsv.includes('T2_ms'));
  const tempCsv = buildTemperatureCsv([{ vial: 'E', formulation: '5% PVP', status: 'ok', measured: 1.85, temperature: 20, temp_unc: 0.4 }]);
  assert.ok(tempCsv.includes('temperature_C'));

  const json = JSON.parse(buildQaReportJson({
    phantom: 'SPIRIT',
    appVersion: '0.1.20261208',
    analyticsEngine: 'pyodide-scipy',
    registrationMode: 'rigid',
    registrationPreset: 'standard',
    referenceTemperatureC: 20,
    seriesPlan: buildSessionPlan([{ name: 'T1.nii.gz' }], 'SPIRIT'),
    seriesStats: [],
    analytics,
  }));
  assert.equal(json.upstream.commit, UPSTREAM_COMMIT);
});

test('raw 4D DWI 2-pass WLLS DTI recovers exact ADC, FA, AD, RD, mono-exponential fallback, and b0-diff SNR', async () => {
  const bvals = parseBvals('0 0 1000 1000 1000 1000 1000 1000 2000 2000 2000 2000 2000 2000');
  const dirs = [
    [0, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 1, 0],
    [1, 0, 1],
    [0, 1, 1],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 1, 0],
    [1, 0, 1],
    [0, 1, 1],
  ];
  const bvecText = [0, 1, 2].map((axis) => dirs.map((d) => d[axis]).join(' ')).join('\n');
  const bvecs = parseBvecs(bvecText);
  const shells = classifyDwiShells(bvals);
  assert.deepEqual(shells.b0Indices, [0, 1]);
  assert.deepEqual(shells.shells.map((s) => s.bValue), [1000, 2000]);

  const nx = 4;
  const ny = 4;
  const nz = 2;
  const nvox = nx * ny * nz;
  const nVols = bvals.length;
  const data = new Float32Array(nvox * nVols);
  const labels = new Uint8Array(nvox);

  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const v = i + j * nx + k * nx * ny;
        const iso = i < 2;
        labels[v] = iso ? 1 : 2;
        const [dxx, dyy, dzz] = iso ? [0.001817, 0.001817, 0.001817] : [0.002, 0.0005, 0.0005];
        for (let t = 0; t < nVols; t += 1) {
          const b = bvals[t];
          const [gx, gy, gz] = bvecs[t];
          const atten = b * (dxx * gx * gx + dyy * gy * gy + dzz * gz * gz);
          const b0Jitter = t === 1 && iso ? ((i + j + k) % 2 === 0 ? 2 : -2) : 0;
          data[t * nvox + v] = 1000 * Math.exp(-atten) + b0Jitter;
        }
      }
    }
  }

  const hdr = makeHeader([nx, ny, nz, nVols]);
  const decoded = await decodeNifti(writeFloat32Nifti(hdr, data, [nx, ny, nz, nVols]));

  const fullFit = fitDiffusionTensorVolume(decoded, bvals, bvecs, { shellFilter: 'all' });
  assert.equal(fullFit.method, 'dti-wlls');
  assert.equal(fullFit.fittedVoxels, nvox);
  assert.ok(Math.abs(fullFit.adcData[0] - 0.001817) < 1e-5, `Expected iso ADC 0.001817, got ${fullFit.adcData[0]}`);
  assert.ok(fullFit.faData[0] < 0.01, `Expected iso FA ~0, got ${fullFit.faData[0]}`);

  const anisoIdx = 2;
  const expectedFa = Math.sqrt((1.5 * ((0.002 - 0.001) ** 2 + 2 * (0.0005 - 0.001) ** 2)) / (0.002 ** 2 + 2 * 0.0005 ** 2));
  assert.ok(Math.abs(fullFit.adcData[anisoIdx] - 0.001) < 1e-5);
  assert.ok(Math.abs(fullFit.adData[anisoIdx] - 0.002) < 1e-5);
  assert.ok(Math.abs(fullFit.rdData[anisoIdx] - 0.0005) < 1e-5);
  assert.ok(Math.abs(fullFit.faData[anisoIdx] - expectedFa) < 1e-4);

  const shellFit = fitDiffusionTensorVolume(decoded, bvals, null, { shellFilter: '1000' });
  assert.equal(shellFit.method, 'mono-exponential-wlls');
  assert.equal(shellFit.shell, 'b1000');
  assert.equal(shellFit.faData, null, 'Scalar mono-exponential fallback must not publish all-zero FA');
  assert.equal(shellFit.faNifti, null);
  assert.ok(Math.abs(shellFit.adcData[0] - 0.001817) < 1e-5);

  // Coplanar 9-direction gradient set in an oblique plane MUST be detected as rank-deficient via QR.
  const coplanarBvals = [0, ...new Array(9).fill(1000)];
  const coplanarBvecs = [
    [0, 0, 0],
    ...Array.from({ length: 9 }, (_, k) => {
      const a = (k / 9) * Math.PI;
      const vx = Math.cos(a);
      const vy = Math.sin(a) * Math.SQRT1_2;
      const vz = Math.sin(a) * Math.SQRT1_2;
      return [vx, vy, vz];
    }),
  ];
  const copData = new Float32Array(nvox * 10);
  for (let t = 0; t < 10; t += 1) {
    copData.fill(t === 0 ? 1000 : 200, t * nvox, (t + 1) * nvox);
  }
  // Make voxel 0 have zero DW signal so its fit fails -> must be NaN, not 0!
  for (let t = 1; t < 10; t += 1) copData[t * nvox + 0] = 0;
  const copDec = await decodeNifti(writeFloat32Nifti(makeHeader([nx, ny, nz, 10]), copData, [nx, ny, nz, 10]));
  const copFit = fitDiffusionTensorVolume(copDec, coplanarBvals, coplanarBvecs);
  assert.equal(copFit.method, 'mono-exponential-wlls');
  assert.equal(copFit.faData, null);
  assert.ok(Number.isNaN(copFit.adcData[0]), 'Unfitted voxel must be NaN, never 0');
  assert.equal(copFit.fittedVoxels, nvox - 1);

  const diffSnr = computeB0DiffSnr(decoded, labels, ['E', 'F'], bvals);
  assert.equal(diffSnr.n_b0, 2);
  assert.ok(Math.abs(diffSnr.pairs['0_1'][0] - 500 * Math.SQRT2) < 0.1);
});

test('Rayleigh SNR, pairwise CNR, and all 7 error-bar variants match upstream definitions', () => {
  const seriesStats = [
    {
      name: 'TE_20',
      totalVolumes: 1,
      volumeIndex: 0,
      rows: [
        { vial: 'A', count: 16, mean: 200, std: 8, median: 198, min: 185, max: 215, p25: 194, p75: 205, mean_mad: 6, median_mad: 5 },
        { vial: 'B', count: 16, mean: 120, std: 4, median: 119, min: 110, max: 130, p25: 116, p75: 123, mean_mad: 3, median_mad: 2.5 },
        { vial: 'Noise', count: 16, mean: 5, std: 4, median: 4.5, min: 1, max: 12, p25: 3, p75: 7, mean_mad: 2, median_mad: 2 },
      ],
    },
  ];
  const raw = computeSnrCnr(seriesStats, { rayleighCorrection: false });
  assert.equal(raw.snr[0][0], 50);
  assert.equal(raw.cnr.A.B[0], 20);

  const ray = computeSnrCnr(seriesStats, { rayleighCorrection: true });
  assert.ok(Math.abs(ray.snr[0][0] - 50 * RAYLEIGH_CORRECTION_FACTOR) < 1e-9);

  const row = seriesStats[0].rows[0];
  assert.deepEqual(computeErrorBounds(row, 'mean', 'sd'), { y: 200, yMin: 192, yMax: 208 });
  assert.deepEqual(computeErrorBounds(row, 'mean', 'se'), { y: 200, yMin: 198, yMax: 202 });
  assert.deepEqual(computeErrorBounds(row, 'mean', '2se'), { y: 200, yMin: 196, yMax: 204 });
  assert.deepEqual(computeErrorBounds(row, 'median', 'mad'), { y: 198, yMin: 193, yMax: 203 });
  assert.deepEqual(computeErrorBounds(row, 'mean', 'iqr'), { y: 200, yMin: 194, yMax: 205 });
  assert.deepEqual(computeErrorBounds(row, 'mean', 'minmax'), { y: 200, yMin: 185, yMax: 215 });
  assert.deepEqual(computeErrorBounds(row, 'max', 'sd'), { y: 215, yMin: null, yMax: null });

  const csv = buildSnrCnrCsv(ray, { vials: ['A'], pairs: { '0_1': [42.5] } });
  assert.ok(csv.includes('SNR,TE_20,A'));
  assert.ok(csv.includes('CNR,TE_20,A vs B,20'));
  assert.ok(csv.includes('b0_diff_SNR,b0_0_1,A,42.5'));
});

test('Vendor comparison, Mean+Median fits, multi-session Group Mean, longitudinal drift, and standalone HTML round-trip', () => {
  const tes = [20, 40, 80, 160];
  const analytics = runJsAnalytics({
    phantom: 'SPIRIT',
    te: {
      times: tes,
      vials: [
        { vial: 'A', means: tes.map((t) => monoExpModel(t, 500, 60)), medians: tes.map((t) => monoExpModel(t, 500, 62)) },
        { vial: 'B', means: tes.map((t) => monoExpModel(t, 500, 120)), medians: tes.map((t) => monoExpModel(t, 500, 118)) },
      ],
    },
  });
  assert.ok(Math.abs(analytics.t2Fits[0].T2_ms - 60) < 0.2);
  assert.ok(Math.abs(analytics.t2FitsMedian[0].T2_ms - 62) < 0.2);

  const t2Comp = buildVendorComparison({
    phantom: 'SPIRIT',
    mapType: 'T2',
    phantomkitFits: analytics.t2Fits,
    phantomkitFitsMedian: analytics.t2FitsMedian,
    vendorSeriesList: [
      {
        name: 'Siemens_T2map.nii.gz',
        rows: [
          { vial: 'A', count: 50, mean: 63, median: 63, std: 2 },
          { vial: 'B', count: 50, mean: 114, median: 114, std: 3 },
        ],
      },
    ],
    referenceTemp: 20,
  });
  assert.equal(t2Comp.vendors[0].nCommonVials, 2);
  assert.ok(Math.abs(t2Comp.vendors[0].perVial.find((r) => r.vial === 'A').pctDiff - 5) < 0.5);
  assert.ok(buildVendorCompareCsv([t2Comp]).includes('Siemens_T2map.nii.gz'));

  const adcComp = buildVendorComparison({
    phantom: 'SPIRIT',
    mapType: 'ADC',
    phantomkitRows: [
      { vial: 'E', count: 40, mean: 0.001817, median: 0.001817, std: 0.00002 },
      { vial: 'F', count: 40, mean: 0.001616, median: 0.001616, std: 0.00002 },
    ],
    vendorSeriesList: [
      {
        name: 'Vendor_ADC_1e6.nii.gz',
        rows: [
          { vial: 'E', count: 40, mean: 1850, median: 1850, std: 20 },
          { vial: 'F', count: 40, mean: 1620, median: 1620, std: 20 },
        ],
      },
    ],
    referenceTemp: 20,
  });
  assert.equal(adcComp.vendors[0].detectedUnit, '10^-6 mm^2/s');
  assert.equal(adcComp.vendors[0].nCommonVials, 2);
  const adcRowE = adcComp.vendors[0].perVial.find((r) => r.vial === 'E');
  assert.ok(Math.abs(adcRowE.phantomkitMean - 1.817) < 1e-4, `Expected PhantomKit ADC 1.817, got ${adcRowE.phantomkitMean}`);
  assert.ok(Math.abs(adcRowE.vendorMean - 1.85) < 1e-4);
  assert.ok(Math.abs(adcRowE.delta - 0.033) < 1e-4);
  assert.ok(Number.isFinite(adcRowE.pctDiff) && Number.isFinite(adcRowE.pkRefPctDiff) && Number.isFinite(adcRowE.vendorRefPctDiff));
  assert.ok(Number.isFinite(adcComp.vendors[0].meanBias));
  assert.ok(Number.isFinite(adcComp.vendors[0].pearsonR));

  // Formula injection neutralization in CSV exports (string starting with '=' prefixed with "'", numbers preserved)
  const formulaCsv = buildVialStatsCsv([{ name: '=HYPERLINK("bad")', role: 'reference', rows: [{ vial: 'A', count: 10, mean: -5.5, std: 1 }] }]);
  assert.ok(formulaCsv.includes("'=HYPERLINK"));
  assert.ok(formulaCsv.includes(',-5.5,'));

  // Longitudinal ADC import from vialStats without a temperature block (uses scaleTo1e3) + undated drift guard
  const undatedAdcJson = buildQaReportJson({
    phantom: 'SPIRIT',
    appVersion: '0.1.20261208',
    analyticsEngine: 'none',
    registrationMode: 'skip',
    registrationPreset: 'fast',
    scanDate: null,
    referenceSeries: 'Undated_ADC',
    referenceTemperatureC: 20,
    seriesPlan: { items: [{ name: 'ADC.nii', relativePath: 'ADC.nii', role: 'adc', isReference: true, paramMs: null, paramSource: 'none' }] },
    seriesStats: [{ name: 'ADC.nii', role: 'adc', rows: [{ vial: 'E', count: 20, mean: 0.0018, std: 0.0001 }] }],
    analytics: { engine: 'none', t1Fits: [], t2Fits: [], temperature: { estimates: [], consensus: null } },
  });
  const parsedUndatedAdc = parsePhantomKitReportDocument(undatedAdcJson, 'undated_adc.json');
  assert.equal(parsedUndatedAdc.dateStr, null, 'Undated report must never inherit execution.timestamp');
  assert.ok(Math.abs(parsedUndatedAdc.metrics.ADC.vals.E - 1.8) < 1e-6);
  const undatedTrend = buildLongitudinalTrend([parsedUndatedAdc, { ...parsedUndatedAdc, id: 'u2', metrics: { ADC: { vals: { E: 2.2 }, se: {}, vials: ['E'] } } }], { metric: 'ADC' });
  assert.equal(undatedTrend.driftByVial.E.slopePerMonth, null, 'Undated sessions must never fabricate drift slope');
  assert.equal(undatedTrend.driftByVial.E.pctChange, null);

  // Upstream Python HTML with bare NaN tokens and [2, null] multi-volume arrays
  const nanUpstreamHtml = `<html><body><script id="phantomkit-data" type="application/json">{"type":"vial_intensity","phantom":"SPIRIT","contrast_mode":"adc","scan_date":"2026-04-01","vials":["E","F"],"means":[[2.0, null], NaN],"stds":[0.1, NaN]}</script></body></html>`;
  const parsedNan = parsePhantomKitReportDocument(nanUpstreamHtml, 'adc_nan.html');
  assert.equal(parsedNan.metrics.ADC.vals.E, 2.0, '[2.0, null] must average only finite values, not coerce null to 0');
  assert.equal(parsedNan.metrics.ADC.vals.F, undefined);

  // Upstream PET HTML with no numeric values must be rejected cleanly
  assert.throws(
    () => parsePhantomKitReportDocument('<script id="phantomkit-data" type="application/json">{"type":"pet_vial_activity","phantom":"PET","vials":["A","B"]}</script>', 'empty_pet.html'),
    /no numeric vial measurements/i,
  );

  const report1Json = buildQaReportJson({
    phantom: 'SPIRIT',
    appVersion: '0.1.20261208',
    analyticsEngine: 'js',
    registrationMode: 'skip',
    registrationPreset: 'fast',
    scanDate: '2026-01-15',
    referenceSeries: 'Jan_Session',
    referenceTemperatureC: 20,
    seriesPlan: { items: [{ name: 'Jan_Session', relativePath: 'Jan_Session', role: 'reference', isReference: true, paramMs: null, paramSource: 'none' }] },
    seriesStats: [],
    analytics,
  });
  const html1 = buildStandaloneHtmlReport({ reportJson: report1Json, title: 'Jan QA' });
  const parsed1 = parsePhantomKitReportDocument(html1, 'jan_report.html');
  assert.equal(parsed1.dateStr, '2026-01-15');
  assert.ok(Math.abs(parsed1.metrics.T2.vals.A - 60) < 0.2);

  const upstreamHtml = `<html><body><script id="phantomkit-data" type="application/json">${JSON.stringify({
    type: 'maps_te',
    phantom: 'SPIRIT',
    scan_date: '2026-03-15',
    session_name: 'Mar_Upstream',
    fit_results: [
      { Vial: 'A', T2_ms: 66.0, T2_se_ms: 0.5 },
      { Vial: 'B', T2_ms: 124.0, T2_se_ms: 1.0 },
    ],
  })}</script></body></html>`;
  const parsed2 = parsePhantomKitReportDocument(upstreamHtml, 'T2_mapping.html');
  assert.equal(parsed2.sourceFormat, 'upstream-html');
  assert.equal(parsed2.dateStr, '2026-03-15');

  const sessionComp = buildSessionComparison([parsed1, parsed2], { metric: 'T2', selectedIndices: [0, 1], referenceTemp: 20 });
  assert.ok(Math.abs(sessionComp.groupMean.A - 63) < 0.2);

  const trend = buildLongitudinalTrend([parsed1, parsed2], { metric: 'T2', referenceTemp: 20 });
  assert.ok(trend.driftByVial.A.pctChange > 9 && trend.driftByVial.A.pctChange < 11);
  assert.ok(trend.driftByVial.A.slopePerMonth > 2.5);
  assert.ok(buildLongitudinalCsv(trend).includes('T2,A,2'));

  const svgs = [
    renderCalibrationCurvesSvg({ formulations: getDiffusionFormulations() }),
    renderSeriesLineSvg({ labels: ['TE20', 'TE80'], values: [12, 8] }),
    renderVendorComparisonSvg(t2Comp),
    renderSessionCompareSvg(sessionComp),
    renderLongitudinalSvg(trend),
  ];
  for (const svg of svgs) {
    assert.ok(svg.startsWith('<svg'), 'Expected SVG markup');
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(svg), 'SVG charts must contain zero hardcoded colour literals');
  }
});

test('DERIVED/TRACEW/ColFA classification, 4D per-frame TI/TE parsing, gradcheck, DWI mask, and interactive HTML export', async () => {
  // TRACEW, ColFA, and DERIVED ImageType get 'derived' role and never become automatic registration reference
  assert.equal(classifySeries('ep2d_diff_TRACEW.nii.gz', null, 'SPIRIT').role, 'derived');
  assert.equal(classifySeries('ep2d_diff_ColFA.nii.gz', null, 'SPIRIT').role, 'derived');
  assert.equal(
    classifySeries('derived_dwi.nii.gz', { ImageType: ['DERIVED', 'PRIMARY', 'DIFFUSION'] }, 'SPIRIT', { bvals: [0, 1000] }).role,
    'derived',
  );
  // Filename-named ADC map with stray bvals must stay 'adc', never enter raw DWI
  assert.equal(classifySeries('scanner_ADC.nii.gz', null, 'SPIRIT', { bvals: [0, 1000] }).role, 'vendor_adc');
  assert.equal(classifySeries('ADC.nii.gz', null, 'SPIRIT', { bvals: [0, 1000] }).role, 'adc');

  // DWI-only session containing TRACEW + ColFA + raw DWI must select raw DWI as reference
  const dwiOnlyPlan = buildSessionPlan(
    [
      { name: 'ep2d_diff_TRACEW.nii.gz', dims: [16, 16, 4, 1] },
      { name: 'ep2d_diff_ColFA.nii.gz', dims: [16, 16, 4, 1] },
      { name: 'ep2d_diff_raw.nii.gz', dims: [16, 16, 4, 8], bvals: [0, 0, 1000, 1000, 1000, 1000, 1000, 1000] },
    ],
    'SPIRIT',
  );
  assert.equal(dwiOnlyPlan.reference.name, 'ep2d_diff_raw.nii.gz');

  // 4D per-frame TI/TE sidecar arrays (consistent whole-array unit conversion!) and generic filename classification
  assert.deepEqual(parsePerFrameTimesMs('50, 100, 200, 400'), [50, 100, 200, 400]);
  assert.deepEqual(parsePerFrameTimesMs([0.5, 11], { fromSidecar: true }), [500, 11000]);
  assert.deepEqual(extractPerFrameTimesMs({ EchoTimes: [0.02, 0.04, 0.08] }, 'te'), [20, 40, 80]);
  assert.equal(
    classifySeries('scan_01.nii.gz', { EchoTime: [0.02, 0.04, 0.08] }, 'SPIRIT', { dims: [16, 16, 4, 3] }).role,
    'te',
  );
  // 3D series must NOT adopt a mismatched multi-frame array
  assert.equal(
    classifySeries('t2_se_TE_40.nii.gz', { EchoTime: [0.02, 0.04, 0.08] }, 'SPIRIT', { dims: [16, 16, 4, 1] }).paramTimesMs,
    null,
  );
  const plan4d = buildSessionPlan(
    [
      {
        name: 't2_mese_4d.nii.gz',
        dims: [16, 16, 4, 3],
        sidecar: { EchoTimes: [0.02, 0.04, 0.08] },
      },
    ],
    'SPIRIT',
  );
  assert.equal(plan4d.teSeries.length, 1);
  assert.deepEqual(plan4d.teSeries[0].paramTimesMs, [20, 40, 80]);
  assert.equal(plan4d.warnings.length, 0);

  // gradcheck: full-rank passes; zero-norm and coplanar fail cleanly
  const goodBvals = [0, 0, 1000, 1000, 1000, 1000, 1000, 1000];
  const goodBvecs = [
    [0, 0, 0],
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [0.7071, 0.7071, 0],
    [0.7071, 0, 0.7071],
    [0, 0.7071, 0.7071],
  ];
  const gcGood = checkDwiGradients(goodBvals, goodBvecs);
  assert.equal(gcGood.ok, true);
  assert.equal(gcGood.tensorRankOk, true);
  assert.equal(gcGood.uniqueDirections, 6);

  const gcBad = checkDwiGradients(goodBvals, goodBvecs.map((v, i) => (i === 2 ? [0, 0, 0] : [v[0], v[1], 0])));
  assert.equal(gcBad.ok, false);
  assert.equal(gcBad.tensorRankOk, false);
  assert.deepEqual(gcBad.zeroNormDwIndices, [2, 4]);
  assert.ok(gcBad.warnings.length >= 2);

  // DWI foreground mask for ANTs N4
  const dwi4d = {
    dims: [4, 4, 2, 2],
    pixdim: [1, 2, 2, 2, 1, 1, 1, 1],
    affine: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1],
    sformCode: 1,
    littleEndian: true,
    data: new Float32Array(4 * 4 * 2 * 2),
  };
  for (let i = 0; i < 16; i += 1) {
    dwi4d.data[i] = 1000; // slice 0 foreground in b0
    dwi4d.data[32 + i] = 400; // slice 0 in DW
  }
  const fg = buildDwiForegroundMask(dwi4d, [0, 1000]);
  assert.equal(fg.maskVoxels, 16);
  assert.equal(fg.maxVal, 1000);
  const decodedMask = await decodeNifti(fg.maskNifti);
  assert.deepEqual(decodedMask.dims.slice(0, 3), [4, 4, 2]);

  // Dual-series SVG overlays (Raw vs Preprocessed) + hiddenLabels + visibleVials + offline interactive HTML
  const dualBar = renderVialComparisonSvg({
    rows: [{ vial: 'A', value: 45 }, { vial: 'B', value: 30 }],
    secondaryRows: [{ vial: 'A', value: 38 }, { vial: 'B', value: 26 }],
    primaryLabel: 'Preprocessed',
    secondaryLabel: 'Raw',
  });
  assert.ok(dualBar.includes('Preprocessed A') && dualBar.includes('Raw A'));
  const dualLine = renderSeriesLineSvg({
    labels: ['Vol 0', 'Vol 1'],
    values: [22, 18],
    secondaryValues: [19, 15],
  });
  assert.ok(dualLine.includes('stroke-dasharray') && dualLine.includes('Raw Vol 0'));
  const html = buildStandaloneHtmlReport({
    reportJson: JSON.stringify({
      phantom: 'SPIRIT',
      execution: { scanDate: '2026-05-01', analyticsEngine: 'js', timestamp: '2026-05-01T00:00:00Z' },
      vialStats: [{ name: 'T1', role: 'reference', rows: [{ vial: 'A', count: 1, mean: 100, std: null, median: 100, min: 100, max: 100, p25: 100, p75: 100, mean_mad: 0, median_mad: 0, snr: 20 }] }],
    }),
    title: 'Interactive Test',
  });
  const actualHash = createHash('sha256').update(OFFLINE_EXPLORER_SCRIPT, 'utf8').digest('base64');
  assert.equal(OFFLINE_EXPLORER_SCRIPT_SHA256, actualHash, 'CSP SHA-256 hash must match OFFLINE_EXPLORER_SCRIPT');
  assert.ok(html.includes(`script-src 'sha256-${actualHash}'`));
  assert.ok(html.includes('id="pk-interactive-explorer"'));
  assert.ok(html.includes('id="pk-off-measure"'));
  assert.ok(html.includes('id="phantomkit-data"'));

  // Raw + Preprocessed SNR/CNR CSV export
  const rawProcCsv = buildSnrCnrCsv(
    { contrasts: ['DWI (b=0)'], vials: ['A'], snr: [[40]], cnr: {}, rayleighFactor: 1 },
    { vials: ['A'], pairs: { '0_1': [50] } },
    { contrasts: ['DWI (b=0)'], vials: ['A'], snr: [[32]], cnr: {}, rayleighFactor: 1 },
    { vials: ['A'], pairs: { '0_1': [41] } },
  );
  assert.ok(rawProcCsv.includes('SNR,DWI (b=0),A,40,1'));
  assert.ok(rawProcCsv.includes('SNR_raw,DWI (b=0),A,32,1'));
  assert.ok(rawProcCsv.includes('b0_diff_SNR_raw,b0_0_1,A,41,1'));
});

test('computeTemplateSimilarity accepts aligned matching phantoms (including inverted contrast) and flags mismatched geometry', () => {
  const n = 20 * 20 * 20;
  const tpl = new Float32Array(n);
  const sameContrast = new Float32Array(n);
  const invertedContrast = new Float32Array(n);
  const mismatchedObject = new Float32Array(n);
  for (let z = 0; z < 20; z += 1) {
    for (let y = 0; y < 20; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        const idx = x + y * 20 + z * 400;
        const r2 = (x - 10) ** 2 + (y - 10) ** 2 + (z - 10) ** 2;
        if (r2 <= 49) {
          const inner = (x - 8) ** 2 + (y - 10) ** 2 <= 9;
          tpl[idx] = inner ? 800 : 400;
          sameContrast[idx] = inner ? 1600 : 800;
          invertedContrast[idx] = inner ? 250 : 900;
        }
        // Thin off-center slab resembling a mismatched scan / different phantom.
        if (z >= 1 && z <= 3 && (x - 4) ** 2 + (y - 4) ** 2 <= 16) {
          mismatchedObject[idx] = 1000;
        }
      }
    }
  }

  const good = computeTemplateSimilarity(sameContrast, tpl);
  assert.equal(good.lowFit, false);
  assert.ok(good.foregroundDice > 0.99);
  assert.ok(good.pearsonR > 0.99);

  const inv = computeTemplateSimilarity(invertedContrast, tpl);
  assert.equal(inv.lowFit, false);
  assert.ok(inv.foregroundDice > 0.99);

  // Noisy aligned scan: background Rician floor lowers foreground Dice below 0.55 while r stays high (> 0.9).
  const noisyAligned = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    noisyAligned[i] = tpl[i] > 0 ? tpl[i] + ((i % 7) - 3) * 15 : 100 + (i % 20);
  }
  const noisy = computeTemplateSimilarity(noisyAligned, tpl);
  assert.ok(noisy.foregroundDice < 0.55, `expected degraded Dice on noisy background, got ${noisy.foregroundDice}`);
  assert.ok(noisy.pearsonR > 0.9, `expected high r on noisy aligned scan, got ${noisy.pearsonR}`);
  assert.equal(noisy.lowFit, false);

  const bad = computeTemplateSimilarity(mismatchedObject, tpl);
  assert.equal(bad.lowFit, true);
  assert.ok(bad.foregroundDice < 0.2);

  const report = JSON.parse(
    buildQaReportJson({
      phantom: '120E',
      appVersion: '0.1.0',
      analyticsEngine: 'js',
      registrationMode: 'rigid',
      registrationPreset: 'fast',
      referenceTemperatureC: 20,
      seriesPlan: { items: [], reference: { name: 'test.nii.gz' } },
      seriesStats: [],
      analytics: {},
      templateSimilarity: bad,
      warnings: ['Low template alignment'],
    }),
  );
  assert.equal(report.execution.templateSimilarity.lowFit, true);
  assert.deepEqual(report.warnings, ['Low template alignment']);
});

test('computeTemplateSimilarity counts all voxels for Dice/overlap and avoids width aliasing on 512x512x196 grids', () => {
  const nx = 512;
  const ny = 512;
  const nz = 196;
  const sliceSize = nx * ny;
  const total = sliceSize * nz;
  const ref = new Float32Array(total);
  const tpl = new Float32Array(total);
  const r2 = 105 * 105;
  // Build one axial slice of two laterally displaced cylinders (x=192 and x=320, y=256, r=105)
  // and replicate it across all 196 slices so exact overlap is known analytically.
  const refSlice = new Float32Array(sliceSize);
  const tplSlice = new Float32Array(sliceSize);
  let sliceRefCount = 0;
  let sliceTplCount = 0;
  let sliceBothCount = 0;
  for (let y = 0; y < ny; y += 1) {
    const dy2 = (y - 256) ** 2;
    if (dy2 > r2) continue;
    const rowOff = y * nx;
    for (let x = 0; x < nx; x += 1) {
      const inRef = (x - 192) ** 2 + dy2 <= r2;
      const inTpl = (x - 320) ** 2 + dy2 <= r2;
      if (inRef) {
        refSlice[rowOff + x] = 500;
        sliceRefCount += 1;
      }
      if (inTpl) {
        tplSlice[rowOff + x] = 500;
        sliceTplCount += 1;
      }
      if (inRef && inTpl) sliceBothCount += 1;
    }
  }
  for (let z = 0; z < nz; z += 1) {
    ref.set(refSlice, z * sliceSize);
    tpl.set(tplSlice, z * sliceSize);
  }

  const expectedOverlap = sliceBothCount * nz;
  const expectedDice = (2 * sliceBothCount) / (sliceRefCount + sliceTplCount);
  const simWithWidth = computeTemplateSimilarity(ref, tpl, { width: nx });
  assert.ok(Math.abs(simWithWidth.foregroundDice - 0.275) <= 0.005, `expected Dice ~0.275, got ${simWithWidth.foregroundDice}`);
  assert.ok(Math.abs(simWithWidth.foregroundDice - expectedDice) < 1e-12);
  assert.equal(simWithWidth.overlapVoxels, expectedOverlap);
  assert.equal(simWithWidth.lowFit, true);
  assert.ok(simWithWidth.pearsonR < 0, `expected negative r for displaced cylinders, got ${simWithWidth.pearsonR}`);
  assert.ok(simWithWidth.nmi < 1.5, `expected NMI well below aliased 2.0 for displaced cylinders, got ${simWithWidth.nmi}`);

  // Even without an explicit width hint, coprime stepping avoids factor-of-2 column aliasing.
  const simDefault = computeTemplateSimilarity(ref, tpl);
  assert.equal(simDefault.overlapVoxels, expectedOverlap);
  assert.ok(Math.abs(simDefault.foregroundDice - 0.275) <= 0.005);
  assert.equal(simDefault.lowFit, true);
});
