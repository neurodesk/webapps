import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createNiftiFromData,
  createNiftiHeaderFromVolume,
  decodeNiftiBuffer,
  readNiftiFrames,
  readNiftiImageData,
} from '@neurodesk/webapp-components/file-io';
import { altRound, getCanonicalHrf, getCanonicalHrfLibrary } from '../src/hrf.js';
import { fracridgeMulti, makePolynomialMatrix, olsMatrix2 } from '../src/linalg.js';
import { findTailThreshold } from '../src/gmm.js';
import {
  buildMultiRunDesign,
  parseEventsOrDesignText,
  parseRoiBoldText,
  resolveParams,
  runGlmSingle,
  selectNoiseRegressors,
} from '../src/glmsingle-core.js';
import { runNiftiPipeline, runRoiPipeline, sortRunEntries, validateRunPairing } from '../src/pipeline.js';

const golden = JSON.parse(readFileSync(new URL('./golden-v120.json', import.meta.url), 'utf8'));

function pearsonCorr(a, b) {
  let n = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    sa += a[i];
    sb += b[i];
    n++;
  }
  const ma = sa / n;
  const mb = sb / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  return cov / Math.sqrt(va * vb);
}

test('HRF library generates 20 distinct peak-normalized waveforms with monotonically shifting peaks', () => {
  assert.equal(altRound(2.5), 3);
  assert.equal(altRound(-2.5), -3);

  const canonical = getCanonicalHrf(2.0, 2.0);
  const lib = getCanonicalHrfLibrary(2.0, 2.0);
  assert.equal(lib.length, 20);
  assert.equal(canonical.length, 26);

  let maxCanonical = 0;
  for (const v of canonical) if (v > maxCanonical) maxCanonical = v;
  assert.ok(Math.abs(maxCanonical - 1.0) < 1e-6);

  const peakIndices = lib.map((h) => {
    let best = 0;
    for (let i = 1; i < h.length; i++) if (h[i] > h[best]) best = i;
    assert.ok(Math.abs(h[best] - 1.0) < 1e-6);
    return best;
  });
  // Library spans early-peaking (HRF 1) to late-peaking (HRF 20)
  assert.ok(peakIndices[19] > peakIndices[0], `expected late HRF peak (${peakIndices[19]}) > early peak (${peakIndices[0]})`);
});

test('polynomial nuisance basis is orthonormal and fractional ridge hits requested OLS norm fractions', () => {
  const poly = makePolynomialMatrix(40, 3);
  assert.equal(poly.rows, 40);
  assert.equal(poly.cols, 4);
  // Check Q^T Q = I
  for (let a = 0; a < 4; a++) {
    for (let b = 0; b < 4; b++) {
      let dot = 0;
      for (let i = 0; i < 40; i++) dot += poly.data[i * 4 + a] * poly.data[i * 4 + b];
      assert.ok(Math.abs(dot - (a === b ? 1 : 0)) < 1e-11);
    }
  }

  // Deterministic design X (30 x 5) and target y (30 x 1)
  const m = 30;
  const p = 5;
  const X = new Float64Array(m * p);
  const Y = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < p; j++) X[i * p + j] = Math.sin((i + 1) * (j + 1.3)) + 0.2 * Math.cos(i * (j + 0.5));
    Y[i] = 2 * X[i * p] - 1.5 * X[i * p + 2] + 0.3 * Math.sin(i * 3.1);
  }
  const fracs = [1.0, 0.7, 0.4, 0.15];
  const [b1, b07, b04, b015] = fracridgeMulti(X, m, p, Y, 1, fracs);
  const norm = (arr) => Math.hypot(...arr);
  const n1 = norm(b1);
  assert.ok(n1 > 0.5);
  assert.ok(Math.abs(norm(b07) / n1 - 0.7) < 0.01);
  assert.ok(Math.abs(norm(b04) / n1 - 0.4) < 0.01);
  assert.ok(Math.abs(norm(b015) / n1 - 0.15) < 0.01);

  // Verify frac=1 matches olsMatrix2
  const F = olsMatrix2(X, m, p);
  for (let j = 0; j < p; j++) {
    let expected = 0;
    for (let i = 0; i < m; i++) expected += F[j * m + i] * Y[i];
    assert.ok(Math.abs(b1[j] - expected) < 1e-5);
  }
});

test('GMM tail threshold separates bimodal distribution and selectNoiseRegressors applies pcstop early stopping', () => {
  const vals = new Float64Array(400);
  for (let i = 0; i < 300; i++) vals[i] = ((i % 25) - 12) * 0.04; // centered near 0
  for (let i = 300; i < 400; i++) vals[i] = 6.0 + ((i % 20) - 10) * 0.08; // centered near 6
  const { threshold, means } = findTailThreshold(vals);
  assert.ok(means[0] < 0.5 && means[1] > 5.0);
  assert.ok(threshold > 1.0 && threshold < 5.0, `unexpected bimodal threshold ${threshold}`);

  // Curve: relative gain [0, 8.0, 9.6, 10.0, 9.2]. With pcstop=1.05, 9.6*1.05 = 10.08 >= 10.0 -> stops at 2 PCs!
  assert.equal(selectNoiseRegressors([-100, -92, -90.4, -90, -90.8], 1.05), 2);
  // With pcstop=1.0, picks strict maximum at 3 PCs.
  assert.equal(selectNoiseRegressors([-100, -92, -90.4, -90, -90.8], 1.0), 3);
});

test('real-data parity against glmsingle_1.2.0_20261112 container across Type A, B, C, and D stages', () => {
  const nVoxels = golden.dims[0] * golden.dims[1] * golden.dims[2];
  const d1 = Float32Array.from(golden.run1_int16);
  const d2 = Float32Array.from(golden.run2_int16);
  const p1 = parseEventsOrDesignText(golden.events1_tsv, golden.nTimes[0], golden.tr);
  const p2 = parseEventsOrDesignText(golden.events2_tsv, golden.nTimes[1], golden.tr);
  const { designs, conditions } = buildMultiRunDesign([p1, p2], golden.nTimes, golden.tr);

  const res = runGlmSingle({
    dataRuns: [d1, d2],
    designRuns: designs,
    nTimesList: golden.nTimes,
    nVoxels,
    nConds: conditions.length,
    conditions,
    params: {
      tr: golden.tr,
      stimdur: golden.stimdur,
      n_pcs: golden.n_pcs,
      wantlibrary: true,
      wantglmdenoise: true,
      wantfracridge: true,
    },
  });

  const ref = golden.ref;
  assert.equal(res.diagnostics.pcnum, ref.pcnum, 'selected GLMdenoise PC count must match container');
  assert.ok(Math.abs(res.diagnostics.brainR2 - ref.brainR2) < 0.02, 'GMM brainR2 threshold matches container');
  assert.ok(pearsonCorr(res.diagnostics.xvaltrend, ref.xvaltrend) > 0.99999, 'xvaltrend matches container');

  // Type A parity
  assert.ok(pearsonCorr(res.typea.onoffR2, ref.typea_onoffR2) > 0.999999);
  assert.ok(pearsonCorr(res.typea.betasmd, ref.typea_betasmd) > 0.999999);

  // Type B parity (exact HRFindex match rate)
  let hrfExact = 0;
  for (let v = 0; v < nVoxels; v++) {
    if (res.typeb.HRFindex[v] === ref.typeb_HRFindex[v]) hrfExact++;
  }
  assert.equal(hrfExact, nVoxels, `HRFindex exact match ${hrfExact}/${nVoxels}`);
  assert.ok(pearsonCorr(res.typeb.R2, ref.typeb_R2) > 0.999999);

  // Noise pool exact match
  for (let v = 0; v < nVoxels; v++) {
    assert.equal(res.typec.noisepool[v], ref.noisepool[v], `noisepool mismatch at voxel ${v}`);
  }

  // Type C parity
  assert.ok(pearsonCorr(res.typec.R2, ref.typec_R2) > 0.99999);

  // Type D parity (R2, FRACvalue, and single-trial betas)
  assert.ok(pearsonCorr(res.typed.R2, ref.typed_R2) > 0.99999);
  for (let v = 0; v < nVoxels; v++) {
    assert.ok(
      Math.abs(res.typed.FRACvalue[v] - ref.typed_FRACvalue[v]) < 1e-4,
      `FRACvalue mismatch at voxel ${v}: ${res.typed.FRACvalue[v]} vs ${ref.typed_FRACvalue[v]}`,
    );
  }
  const nTrials = res.diagnostics.totalTrials;
  for (const [vIdx, key] of [
    [0, 'typed_betasmd_v0'],
    [21, 'typed_betasmd_v21'],
    [42, 'typed_betasmd_v42'],
  ]) {
    const jsSlice = Array.from(res.typed.betasmd.subarray(vIdx * nTrials, (vIdx + 1) * nTrials));
    assert.ok(pearsonCorr(jsSlice, ref[key]) > 0.999999, `betasmd corr mismatch at voxel ${vIdx}`);
    for (let k = 0; k < nTrials; k++) {
      assert.ok(Math.abs(jsSlice[k] - ref[key][k]) < 1e-3, `beta diff at v=${vIdx}, trial=${k}`);
    }
  }
  // Verify multi-run Type B LSS per-run percent-BOLD scaling matches v1.2.0 container
  const lssRes = runGlmSingle({
    dataRuns: [d1, d2],
    designRuns: designs,
    nTimesList: golden.nTimes,
    nVoxels,
    nConds: conditions.length,
    conditions,
    params: {
      tr: golden.tr,
      stimdur: golden.stimdur,
      wantlibrary: true,
      wantglmdenoise: false,
      wantfracridge: false,
      wantlss: true,
    },
  });
  for (const [vIdx, key] of [
    [0, 'typeb_lss_betasmd_v0'],
    [21, 'typeb_lss_betasmd_v21'],
  ]) {
    const jsSlice = Array.from(lssRes.typeb.betasmd.subarray(vIdx * nTrials, (vIdx + 1) * nTrials));
    assert.ok(pearsonCorr(jsSlice, ref[key]) > 0.999999, `multi-run LSS corr mismatch at voxel ${vIdx}`);
    for (let k = 0; k < nTrials; k++) {
      assert.ok(
        Math.abs(jsSlice[k] - ref[key][k]) < 1e-3,
        `multi-run LSS diff at v=${vIdx}, trial=${k}: ${jsSlice[k]} vs ${ref[key][k]}`,
      );
    }
  }
});

test('NIfTI pipeline round-trips 4D betas, 1-based HRFindex, real 3D mask compaction, LSS export, and diagnostics', async () => {
  const dims3 = golden.dims;
  const [nt1, nt2] = golden.nTimes;
  const hdr1 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, golden.tr, 1, 1, 1],
  });
  const hdr2 = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt2, 1, 1, 1],
    pixDims: [1, 3, 3, 4, golden.tr, 1, 1, 1],
  });
  const b1 = createNiftiFromData(Float32Array.from(golden.run1_int16), hdr1, { dims: [...dims3, nt1], clampCalMax: false });
  const b2 = createNiftiFromData(Float32Array.from(golden.run2_int16), hdr2, { dims: [...dims3, nt2], clampCalMax: false });

  // Full unmasked run with wantlss=true exports both Type D betasmd and Type B LSS betasLss + full provenance
  const out = await runNiftiPipeline({
    boldRuns: [
      { name: 'sub-01_run-1_bold.nii', buffer: b1 },
      { name: 'sub-01_run-2_bold.nii', buffer: b2 },
    ],
    eventTexts: [
      { name: 'sub-01_run-1_events.tsv', text: golden.events1_tsv },
      { name: 'sub-01_run-2_events.tsv', text: golden.events2_tsv },
    ],
    params: { tr: golden.tr, stimdur: golden.stimdur, n_pcs: golden.n_pcs, wantlss: true },
  });

  assert.equal(out.finalStage, 'typed');
  assert.equal(out.diagnostics.pcnum, golden.ref.pcnum);
  assert.ok(out.files.betasLss, 'wantlss=true with Type D must also export Type B LSS betas');

  const designInfo = JSON.parse(out.tables.designInfoJson);
  assert.ok(typeof designInfo.appVersion === 'string' && designInfo.appVersion.length > 0);
  assert.equal(designInfo.parameters.wantlss, true);
  assert.equal(designInfo.parameters.wantpercentbold, true);
  assert.equal(designInfo.parameters.wantautoscale, true);
  assert.equal(designInfo.parameters.n_pcs, golden.n_pcs);
  assert.equal(designInfo.parameters.pcstop, 1.05);
  assert.equal(designInfo.parameters.fracs.length, 20);

  // Verify 4D betasmd and betasLss NIfTI dimensions & distinct values
  const betasVol = readNiftiFrames(await decodeNiftiBuffer(out.files.betasmd), Float32Array);
  const lssVol = readNiftiFrames(await decodeNiftiBuffer(out.files.betasLss), Float32Array);
  assert.deepEqual(betasVol.dims, dims3);
  assert.equal(betasVol.frames, 48);
  assert.equal(lssVol.frames, 48);
  assert.ok(Math.abs(lssVol.data[0] - golden.ref.typeb_lss_betasmd_v0[0]) < 1e-3);
  assert.ok(Math.abs(lssVol.data[0] - betasVol.data[0]) > 1e-2, 'LSS betas must differ from Type D ridge betas');

  const hrfVol = readNiftiImageData(await decodeNiftiBuffer(out.files.hrfIndex), Float32Array);
  assert.equal(Math.round(hrfVol.data[0]), golden.ref.typeb_HRFindex[0] + 1);

  // Mask-first compaction: unmasked volume exceeds a 5,000-sample cap (18,688 samples),
  // whereas a 10-voxel brain mask (2,920 active samples) passes and zeroes voxels outside the mask.
  await assert.rejects(
    runNiftiPipeline({
      boldRuns: [
        { name: 'sub-01_run-1_bold.nii', buffer: b1 },
        { name: 'sub-01_run-2_bold.nii', buffer: b2 },
      ],
      eventTexts: [
        { name: 'sub-01_run-1_events.tsv', text: golden.events1_tsv },
        { name: 'sub-01_run-2_events.tsv', text: golden.events2_tsv },
      ],
      params: { tr: golden.tr, stimdur: golden.stimdur, wantglmdenoise: false, wantfracridge: false },
      maxTotalSamples: 5000,
    }),
    /browser limit/i,
  );

  const maskData = new Float32Array(64);
  for (let v = 0; v < 10; v++) maskData[v] = 1;
  const maskHdr = createNiftiHeaderFromVolume({
    dims: [3, ...dims3, 1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, 0, 1, 1, 1],
  });
  const maskBuf = createNiftiFromData(maskData, maskHdr, { dims: dims3, clampCalMax: false });
  const maskedOut = await runNiftiPipeline({
    boldRuns: [
      { name: 'sub-01_run-1_bold.nii', buffer: b1 },
      { name: 'sub-01_run-2_bold.nii', buffer: b2 },
    ],
    eventTexts: [
      { name: 'sub-01_run-1_events.tsv', text: golden.events1_tsv },
      { name: 'sub-01_run-2_events.tsv', text: golden.events2_tsv },
    ],
    maskBuffer: maskBuf,
    params: { tr: golden.tr, stimdur: golden.stimdur, wantglmdenoise: false, wantfracridge: false },
    maxTotalSamples: 5000,
  });
  assert.equal(maskedOut.masked, true);
  assert.equal(JSON.parse(maskedOut.tables.designInfoJson).input.activeMaskVoxels, 10);
  const maskedHrf = readNiftiImageData(await decodeNiftiBuffer(maskedOut.files.hrfIndex), Float32Array);
  assert.ok(maskedHrf.data[0] >= 1 && maskedHrf.data[0] <= 20, 'in-mask voxel has valid 1..20 HRF index');
  assert.equal(maskedHrf.data[15], 0, 'out-of-mask voxel must be 0 in HRFindex NIfTI');
  assert.equal(maskedOut.inspectArrays.finalBetas[15 * 48], 0, 'out-of-mask voxel betas must be 0');

  // NaN sample warning & missing-TR default warning
  const nanRun = Float32Array.from(golden.run1_int16);
  nanRun[5 * 64 + 0] = Number.NaN;
  const noTrHdr = createNiftiHeaderFromVolume({
    dims: [4, ...dims3, nt1, 1, 1, 1],
    pixDims: [1, 3, 3, 4, 2, 1, 1, 1],
  });
  const nanBuf = createNiftiFromData(nanRun, noTrHdr, { dims: [...dims3, nt1], clampCalMax: false });
  // Explicitly clear pixdim[4] (TR) in NIfTI header to 0 to test missing-TR fallback warning
  new DataView(nanBuf).setFloat32(92, 0, true);
  const nanOut = await runNiftiPipeline({
    boldRuns: [{ name: 'sub-01_run-1_bold.nii', buffer: nanBuf }],
    eventTexts: [{ name: 'sub-01_run-1_events.tsv', text: golden.events1_tsv }],
    params: { stimdur: golden.stimdur, wantlss: true },
  });
  assert.equal(nanOut.finalStage, 'typeb');
  assert.equal(nanOut.diagnostics.totalTrials, 24);
  assert.ok(nanOut.diagnostics.warnings.some((w) => /non-finite/i.test(w)), 'must warn on NaN sample replacement');
  assert.ok(nanOut.diagnostics.warnings.some((w) => /defaulted to 2\.0 s/i.test(w)), 'must warn on silent TR default');
  assert.ok(nanOut.diagnostics.warnings.some((w) => /repeat/i.test(w)));
});

test('ROI pipeline defaults GLMdenoise off, caps small noise-pool PCs, aligns reordered ROI columns, and validates inputs', () => {
  const nRois = 6;
  const nt1 = golden.nTimes[0];
  const nt2 = golden.nTimes[1];
  const labels = ['=CMD()', 'V1_L', 'M1_R', 'FEF_L', 'IPS_R', 'Noise_CSF'];
  const buildTsv = (arr, nt, order = [0, 1, 2, 3, 4, 5]) => {
    const lines = [order.map((idx) => labels[idx]).join('\t')];
    for (let t = 0; t < nt; t++) {
      const row = order.map((v) => String(arr[t * 64 + v]));
      lines.push(row.join('\t'));
    }
    return `${lines.join('\n')}\n`;
  };
  const r1Text = buildTsv(golden.run1_int16, nt1);
  const r2Text = buildTsv(golden.run2_int16, nt2);
  const r2ReversedText = buildTsv(golden.run2_int16, nt2, [5, 4, 3, 2, 1, 0]);
  const parsed = parseRoiBoldText(r1Text);
  assert.equal(parsed.nRois, nRois);
  assert.equal(parsed.nTimes, nt1);

  // Default ROI run turns GLMdenoise off so small ROI sets are not wiped out
  const defaultOut = runRoiPipeline({
    roiRuns: [
      { name: 'roi_run-1.tsv', text: r1Text },
      { name: 'roi_run-2.tsv', text: r2Text },
    ],
    eventTexts: [
      { name: 'run-1_events.tsv', text: golden.events1_tsv },
      { name: 'run-2_events.tsv', text: golden.events2_tsv },
    ],
    params: { tr: 2.0, stimdur: 2.0 },
  });
  assert.equal(defaultOut.mode, 'roi');
  assert.equal(defaultOut.diagnostics.wantglmdenoise, false);
  assert.equal(defaultOut.diagnostics.pcnum, 0);
  for (let v = 0; v < nRois; v++) {
    let rms = 0;
    for (let k = 0; k < 48; k++) rms += defaultOut.inspectArrays.finalBetas[v * 48 + k] ** 2;
    assert.ok(Math.sqrt(rms / 48) > 0.1, `ROI ${v} must retain non-zero betas in default ROI mode`);
  }
  assert.ok(defaultOut.tables.betasTsv.includes("'=CMD()"), 'formula-like ROI label must be escaped in TSV download');
  assert.ok(!defaultOut.tables.betasRawTsv.includes("'=CMD()"), 'raw handoff TSV keeps original label');

  // Reversed run-2 columns are reordered automatically with a warning to produce identical betas
  const reorderedOut = runRoiPipeline({
    roiRuns: [
      { name: 'roi_run-1.tsv', text: r1Text },
      { name: 'roi_run-2.tsv', text: r2ReversedText },
    ],
    eventTexts: [
      { name: 'run-1_events.tsv', text: golden.events1_tsv },
      { name: 'run-2_events.tsv', text: golden.events2_tsv },
    ],
    params: { tr: 2.0, stimdur: 2.0 },
  });
  assert.ok(reorderedOut.diagnostics.warnings.some((w) => /reordered/i.test(w)));
  for (let i = 0; i < defaultOut.inspectArrays.finalBetas.length; i++) {
    assert.ok(Math.abs(reorderedOut.inspectArrays.finalBetas[i] - defaultOut.inspectArrays.finalBetas[i]) < 1e-5);
  }

  // Explicit GLMdenoise on 6 ROIs caps PCs below pool rank, warns, and does not wipe out ROIs
  const denoiseRoiOut = runRoiPipeline({
    roiRuns: [
      { name: 'roi_run-1.tsv', text: r1Text },
      { name: 'roi_run-2.tsv', text: r2Text },
    ],
    eventTexts: [
      { name: 'run-1_events.tsv', text: golden.events1_tsv },
      { name: 'run-2_events.tsv', text: golden.events2_tsv },
    ],
    params: { tr: 2.0, stimdur: 2.0, wantglmdenoise: true, n_pcs: 10 },
  });
  assert.ok(denoiseRoiOut.diagnostics.effectiveNPcs <= 3, 'PC count must be capped well below small pool rank');
  assert.ok(denoiseRoiOut.diagnostics.warnings.some((w) => /capped max PCs/i.test(w)));
  for (let v = 0; v < nRois; v++) {
    let rms = 0;
    for (let k = 0; k < 48; k++) rms += denoiseRoiOut.inspectArrays.finalBetas[v * 48 + k] ** 2;
    assert.ok(Math.sqrt(rms / 48) > 0.05, `ROI ${v} must not be zeroed out by rank-capped GLMdenoise`);
  }

  // Mismatched ROI names must be rejected
  assert.throws(
    () =>
      runRoiPipeline({
        roiRuns: [
          { name: 'roi_run-1.tsv', text: r1Text },
          { name: 'roi_run-2.tsv', text: r2Text.replace('Noise_CSF', 'Wrong_Label') },
        ],
        eventTexts: [
          { name: 'run-1_events.tsv', text: golden.events1_tsv },
          { name: 'run-2_events.tsv', text: golden.events2_tsv },
        ],
        params: { tr: 2.0, stimdur: 2.0 },
      }),
    /column names do not match/i,
  );

  assert.throws(() => resolveParams({ tr: -1, stimdur: 2 }), /TR/);
  assert.throws(() => resolveParams({ tr: 2, stimdur: 2, pcstop: 0.5 }), /pcstop/);
});

test('BIDS session/run sorting, run-pairing checks, and strict table parsers prevent silent data corruption', () => {
  // Session-aware sorting
  const sorted = sortRunEntries([
    { name: 'sub-01_ses-02_run-1_bold.nii' },
    { name: 'sub-01_ses-01_run-2_bold.nii' },
    { name: 'sub-01_ses-01_run-1_bold.nii' },
  ]);
  assert.deepEqual(
    sorted.map((e) => e.name),
    ['sub-01_ses-01_run-1_bold.nii', 'sub-01_ses-01_run-2_bold.nii', 'sub-01_ses-02_run-1_bold.nii'],
  );

  // Run and session mismatches must throw
  assert.throws(
    () =>
      validateRunPairing(
        [{ name: 'sub-01_run-1_bold.nii' }, { name: 'sub-01_run-2_bold.nii' }],
        [{ name: 'sub-01_run-4_events.tsv' }, { name: 'sub-01_run-7_events.tsv' }],
      ),
    /Run label mismatch/i,
  );
  assert.throws(
    () =>
      validateRunPairing(
        [{ name: 'sub-01_ses-01_run-1_bold.nii' }],
        [{ name: 'sub-01_ses-02_run-1_events.tsv' }],
      ),
    /Session label mismatch/i,
  );
  assert.throws(
    () =>
      validateRunPairing(
        [{ name: 'sub-01_task-rest_run-1_bold.nii' }],
        [{ name: 'sub-01_task-flanker_run-1_events.tsv' }],
      ),
    /Task label mismatch/i,
  );

  // Blank leading onset cell must NOT shift duration into onset
  assert.throws(
    () => parseEventsOrDesignText('onset\tduration\ttrial_type\n\t2\tcondA\n', 50, 2),
    /blank or n\/a onset/i,
  );
  // Interior blank row in events.tsv must be rejected
  assert.throws(
    () => parseEventsOrDesignText('onset\tduration\ttrial_type\n2\t2\tcondA\n\t\t\n6\t2\tcondB\n', 50, 2),
    /row 3 is blank/i,
  );

  // Blank ROI cell, tab-only scrubbed row, empty interior row, and scrubbed row 1 in headerless ROI table must ALL be rejected
  const blankRoiRows = ['A\tB', ...Array.from({ length: 12 }, (_, i) => (i === 3 ? '100\t' : '100\t200'))].join('\n');
  assert.throws(() => parseRoiBoldText(blankRoiRows), /Blank value/i);
  const tabOnlyRoiRows = ['A\tB', ...Array.from({ length: 12 }, (_, i) => (i === 4 ? '\t' : '100\t200'))].join('\n');
  assert.throws(() => parseRoiBoldText(tabOnlyRoiRows), /empty or tab-only/i);
  const emptyLineRoiRows = ['A\tB', ...Array.from({ length: 12 }, (_, i) => (i === 5 ? '' : '100\t200'))].join('\n');
  assert.throws(() => parseRoiBoldText(emptyLineRoiRows), /empty or tab-only/i);
  const scrubbedFirstTabOnly = ['\t', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstTabOnly), /row 1 is blank or tab-only/i);
  const scrubbedFirstMixedBlank = ['100\t', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstMixedBlank), /row 1 contains blank/i);
  const scrubbedFirstMixedNa = ['n/a\t200', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstMixedNa), /row 1 contains missing or non-finite/i);
  const scrubbedFirstNan = ['nan\t200', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstNan), /row 1 contains missing or non-finite/i);
  const scrubbedFirstSignedNan = ['-nan\t200', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstSignedNan), /row 1 contains missing or non-finite/i);
  const scrubbedFirstPandasNa = ['<NA>\t200', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstPandasNa), /row 1 contains missing or non-finite/i);
  const scrubbedFirstUpperNa = ['100\tNA', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstUpperNa), /row 1 contains missing or non-finite/i);
  const scrubbedFirstInf = ['Inf\t200', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedFirstInf), /row 1 contains missing or non-finite/i);
  const scrubbedSingleColNan = ['nan', ...Array.from({ length: 12 }, () => '100')].join('\n');
  assert.throws(() => parseRoiBoldText(scrubbedSingleColNan), /row 1 contains missing or non-finite/i);
  assert.throws(
    () => parseEventsOrDesignText(['nan\t0', '0\t1', '1\t0'].join('\n'), 3, 2),
    /row 1 contains missing or non-finite/i,
  );
  // Real text header containing an anatomical abbreviation like "NA" alongside "V1" remains valid
  const realHeaderWithNa = ['NA\tV1', ...Array.from({ length: 12 }, () => '100\t200')].join('\n');
  const parsedHeaderWithNa = parseRoiBoldText(realHeaderWithNa);
  assert.deepEqual(parsedHeaderWithNa.labels, ['NA', 'V1']);
  assert.equal(parsedHeaderWithNa.nTimes, 12);

  // n/a trial_type is skipped with warning; off-grid onsets & same-condition merges emit warnings
  const parsed = parseEventsOrDesignText(
    'onset\tduration\ttrial_type\n2.3\t2\tcondA\n2.4\t2\tcondA\n10\t2\tn/a\n20\t2\tcondB\n',
    40,
    2,
  );
  assert.equal(parsed.events.length, 3);
  assert.ok(parsed.warnings.some((w) => /n\/a trial_type/i.test(w)));
  const built = buildMultiRunDesign([parsed], [40], 2);
  assert.deepEqual(built.conditions, ['condA', 'condB']);
  assert.ok(built.warnings.some((w) => /off-grid/i.test(w)));
  assert.ok(built.warnings.some((w) => /merged/i.test(w)));
});
