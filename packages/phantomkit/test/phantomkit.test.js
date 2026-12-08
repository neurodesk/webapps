import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PHANTOMS,
  UPSTREAM_COMMIT,
  buildMriRigidArgs,
  buildPetMovingMask,
  buildPetRigidArgs,
  buildQaReportJson,
  buildRelaxometryCsv,
  buildSessionPlan,
  buildTemperatureCsv,
  buildVialLabelColormap,
  buildVialStatsCsv,
  classifySeries,
  combineVialMasks,
  decodeNifti,
  decodeNiftiHeader,
  detectAdcUnit,
  estimatePhantomTemperatures,
  estimateTemperature,
  extract3dVolume,
  extractVialStats,
  fitT1InversionRecovery,
  fitT2SpinEcho,
  getPhantomSpec,
  gzipBytes,
  invRecModel,
  loadCalibrationReference,
  monoExpModel,
  padSingleSliceVolume,
  regridLabelsNearest,
  renderRelaxometryCurveSvg,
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

  // Quantitative parametric T1/T2 maps must NOT be classified as IR/TE acquisitions.
  assert.equal(classifySeries('vendor_T1_map_001.nii.gz').role, 'contrast');
  assert.equal(classifySeries('vendor_T2_map_002.nii.gz').role, 'contrast');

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

  // Unidentifiable cases: duplicate acquisition times and flat/all-zero signal MUST fail.
  const dupTe = fitT2SpinEcho([20, 20], [{ vial: 'DUP', means: [500, 480] }]);
  assert.equal(dupTe[0].status, 'failed');
  const zeroTe = fitT2SpinEcho([20, 60, 120], [{ vial: 'ZERO', means: [0, 0, 0] }]);
  assert.equal(zeroTe[0].status, 'failed');
  const flatIr = fitT1InversionRecovery([100, 500, 1500], [{ vial: 'FLAT', means: [42, 42, 42] }]);
  assert.equal(flatIr[0].status, 'failed');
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
