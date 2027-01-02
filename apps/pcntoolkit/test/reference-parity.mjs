import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTable } from '@neurodesk/datascience-core/table';
import { createScaler } from '../src/engine/scaler.js';
import { matMulAtA } from '../src/engine/linalg.js';
import { encodeBatchCols, fitBatchMaps, fitPredictResponse } from '../src/engine/normative.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const summary = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'fcon1000-reference-summary.json'), 'utf8'),
);

const resFetch = await fetch(summary.fcon1000_url);
if (!resFetch.ok) throw new Error(`Failed to fetch pinned FCON1000 CSV: HTTP ${resFetch.status}`);
const buf = Buffer.from(await resFetch.arrayBuffer());
const sha = createHash('sha256').update(buf).digest('hex');
assert.equal(sha, summary.fcon1000_sha256, 'Pinned FCON1000 SHA-256 mismatch');

const table = parseTable(buf.toString('utf8'));
const colIdx = new Map(table.headers.map((c, i) => [c, i]));
const sexMap = { '0': 'F', '1': 'M' };

function maxAbsDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

function verifyRun(runKey, blrOptions, inscalerType = 'standardize', outscalerType = 'standardize') {
  const tr = summary.train_indices;
  const te = summary.test_indices;
  const ageCol = colIdx.get('age');
  const sexCol = colIdx.get('sex');
  const siteCol = colIdx.get('site');

  const inscaler = createScaler(inscalerType).fit(Float64Array.from(tr, (i) => Number(table.rows[i][ageCol])));
  const trainX = inscaler.transform(Float64Array.from(tr, (i) => Number(table.rows[i][ageCol])));
  const testX = inscaler.transform(Float64Array.from(te, (i) => Number(table.rows[i][ageCol])));

  const trSex = tr.map((i) => sexMap[table.rows[i][sexCol]] ?? table.rows[i][sexCol]);
  const trSite = tr.map((i) => table.rows[i][siteCol]);
  const teSex = te.map((i) => sexMap[table.rows[i][sexCol]] ?? table.rows[i][sexCol]);
  const teSite = te.map((i) => table.rows[i][siteCol]);

  const { beMaps, batchLevelCounts, encoded: trainBe } = fitBatchMaps([trSex, trSite], ['sex', 'site']);
  const { encoded: testBe } = encodeBatchCols([teSex, teSite], ['sex', 'site'], beMaps);
  const testBatchKeys = te.map((_, i) => `${teSex[i]}\u0000${teSite[i]}`);

  for (const [idp, rRef] of Object.entries(summary.runs[runKey])) {
    const yCol = colIdx.get(idp);
    const trainY = Float64Array.from(tr, (i) => Number(table.rows[i][yCol]));
    const testY = Float64Array.from(te, (i) => Number(table.rows[i][yCol]));
    const out = fitPredictResponse({
      responseName: idp,
      trainX,
      nTrain: tr.length,
      P: 1,
      trainBe,
      trainY,
      testX,
      nTest: te.length,
      testBe,
      testY,
      testBatchKeys,
      batchLevelCounts,
      inscalers: [inscaler],
      outscalerType,
      blrOptions,
    });

    assert.ok(maxAbsDiff(out.blr.basisFunctionMean.knots, rRef.knots) < 1e-10, `${runKey}:${idp} knots`);
    const { data: Phi, cols: D } = out.blr.buildPhi(trainX, tr.length, 1, trainBe, batchLevelCounts);
    const PhiTPhi = matMulAtA(Phi, tr.length, D);
    const nlz0 = out.blr.evaluateLoglik(new Float64Array(out.blr.hyp.length).fill(1), Phi, PhiTPhi, out.outscaler.transform(trainY), tr.length, D).nlZ;
    assert.ok(Math.abs(nlz0 - rRef.nlz_hyp0) / Math.max(1, Math.abs(rRef.nlz_hyp0)) < 1e-10, `${runKey}:${idp} nlz0`);
    assert.ok(maxAbsDiff(out.blr.hyp, rRef.hyp) < 1e-6, `${runKey}:${idp} hyp`);
    for (const k of ['EXPV', 'Rho', 'R2', 'SMSE', 'MSLL', 'MLL', 'MACE', 'MAPE', 'ShapiroW', 'Skewness', 'Kurtosis']) {
      assert.ok(Math.abs(out.metrics[k] - rRef.statistics[k]) < 1e-5, `${runKey}:${idp} ${k}`);
    }
    assert.ok(Math.abs(out.metrics.RMSE - rRef.statistics.RMSE) / Math.max(1, rRef.statistics.RMSE) < 1e-5, `${runKey}:${idp} RMSE`);
  }
}

verifyRun('unwarped_lbfgsb', { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5 }, fixedEffect: true, warpName: null, optimizer: 'l-bfgs-b' });
verifyRun('warped_lbfgsb', { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5 }, fixedEffect: true, warpName: 'WarpSinhArcsinh', optimizer: 'l-bfgs-b' });
verifyRun('warped_nelder_mead', { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5 }, fixedEffect: true, warpName: 'WarpSinhArcsinh', optimizer: 'nelder-mead' });
verifyRun('quantile_minmax', { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5, knotMethod: 'quantile' }, fixedEffect: true, warpName: null, optimizer: 'l-bfgs-b' }, 'minmax', 'minmax');
verifyRun('no_fixed_effect', { basisType: 'bspline', basisOptions: { degree: 3, nknots: 5 }, fixedEffect: false, warpName: null, optimizer: 'l-bfgs-b' });

console.log('All 5 PCNtoolkit v1.4.1 FCON1000 reference parity suites passed.');
