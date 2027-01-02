/**
 * Web Worker for non-blocking PCNtoolkit BLR normative model fitting.
 */

import { createScaler } from './engine/scaler.js';
import {
  encodeBatchCols,
  fitBatchMaps,
  fitPredictResponse,
  stratifiedSplit,
} from './engine/normative.js';

self.onmessage = (event) => {
  const { type, payload } = event.data;
  if (type !== 'fit') return;

  try {
    const {
      trainTable,
      testTable,
      covariateNames,
      batchNames,
      responseNames,
      subjectIdName,
      splitMode,
      seed,
      excludeUnseenBatchLevels,
      inscalerType,
      outscalerType,
      blrOptions,
    } = payload;

    const hasSeparateTest = Boolean(testTable);
    const P = covariateNames.length;
    const B = batchNames.length;
    const usesBatchEffects = Boolean((blrOptions.fixedEffect || blrOptions.fixedEffectSlope) && B > 0);

    // Validate numeric columns exist in both train and (optional) test tables
    for (const col of [...covariateNames, ...responseNames]) {
      if (!trainTable.numericCols[col]) {
        throw new Error(`Column "${col}" is missing or non-numeric in the training table.`);
      }
      if (hasSeparateTest && !testTable.numericCols[col]) {
        throw new Error(`Column "${col}" is missing or non-numeric in the test table.`);
      }
    }
    for (const col of batchNames) {
      if (!trainTable.stringCols[col]) {
        throw new Error(`Batch column "${col}" is missing in the training table.`);
      }
      if (hasSeparateTest && !testTable.stringCols[col]) {
        throw new Error(`Batch column "${col}" is missing in the test table.`);
      }
    }

    // Resolve indices for complete covariate & batch rows
    const validRows = (tbl) => {
      const out = [];
      for (let i = 0; i < tbl.nRows; i++) {
        let ok = true;
        for (let p = 0; p < P; p++) {
          if (!Number.isFinite(tbl.numericCols[covariateNames[p]][i])) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        for (let b = 0; b < B; b++) {
          const v = tbl.stringCols[batchNames[b]][i];
          if (v === '' || v == null) {
            ok = false;
            break;
          }
        }
        if (ok) out.push(i);
      }
      return out;
    };

    const trainSrc = trainTable;
    const testSrc = hasSeparateTest ? testTable : trainTable;
    let trainIndices;
    let testIndices;

    if (hasSeparateTest) {
      trainIndices = validRows(trainTable);
      testIndices = validRows(testTable);
    } else {
      const allValid = validRows(trainTable);
      if (splitMode === 'insample') {
        trainIndices = allValid;
        testIndices = allValid;
      } else {
        const trainFrac = splitMode === '70-30' ? 0.7 : 0.8;
        const strataKeys = B > 0
          ? allValid.map((idx) => batchNames.map((b) => trainTable.stringCols[b][idx]).join('\u0000'))
          : null;
        const split = stratifiedSplit(allValid.length, strataKeys, trainFrac, seed ?? 42);
        trainIndices = split.trainIndices.map((k) => allValid[k]);
        testIndices = split.testIndices.map((k) => allValid[k]);
      }
    }

    if (trainIndices.length < 5) {
      throw new Error(`Not enough complete training observations (${trainIndices.length}). Need at least 5.`);
    }
    if (testIndices.length < 1) {
      throw new Error('No complete test observations available for evaluation.');
    }

    // Fit batch maps on training set
    const trainBatchCols = batchNames.map((b) => trainIndices.map((i) => trainSrc.stringCols[b][i]));
    const { beMaps, batchLevelCounts, encoded: trainBeFull } = fitBatchMaps(trainBatchCols, batchNames);

    // Encode test batch columns and detect unseen batch levels (for both intercept and slope fixed effects)
    let testBatchCols = batchNames.map((b) => testIndices.map((i) => testSrc.stringCols[b][i]));
    let encodedTest = encodeBatchCols(testBatchCols, batchNames, beMaps);

    let excludedUnseenCount = 0;
    if (usesBatchEffects && encodedTest.unseenRows.length > 0) {
      if (!excludeUnseenBatchLevels) {
        self.postMessage({
          type: 'unseen-batch',
          unseenSummary: encodedTest.unseenSummary,
          unseenCount: encodedTest.unseenRows.length,
          totalTest: testIndices.length,
        });
        return;
      }
      const unseenSet = new Set(encodedTest.unseenRows);
      excludedUnseenCount = unseenSet.size;
      testIndices = testIndices.filter((_, pos) => !unseenSet.has(pos));
      if (testIndices.length < 1) {
        throw new Error('All test rows had unseen batch levels; none remain after exclusion.');
      }
      testBatchCols = batchNames.map((b) => testIndices.map((i) => testSrc.stringCols[b][i]));
      encodedTest = encodeBatchCols(testBatchCols, batchNames, beMaps);
    }

    const testBeFull = B > 0 ? encodedTest.encoded : null;
    const trainBeUse = B > 0 ? trainBeFull : null;

    // Fit covariate scalers on full training split
    const trainRawCols = covariateNames.map((c) => Float64Array.from(trainIndices, (i) => trainSrc.numericCols[c][i]));
    const testRawCols = covariateNames.map((c) => Float64Array.from(testIndices, (i) => testSrc.numericCols[c][i]));
    const covariateMeans = trainRawCols.map((col) => {
      let s = 0;
      for (let i = 0; i < col.length; i++) s += col[i];
      return s / col.length;
    });

    const inscalers = trainRawCols.map((col) => createScaler(inscalerType).fit(col));
    const inscalersJson = inscalers.map((s) => s.toJSON());

    const packScaledX = (rawCols, N) => {
      const X = new Float64Array(N * P);
      for (let p = 0; p < P; p++) {
        const scaled = inscalers[p].transform(rawCols[p]);
        for (let i = 0; i < N; i++) X[i * P + p] = scaled[i];
      }
      return X;
    };

    const trainXFull = packScaledX(trainRawCols, trainIndices.length);
    const testXFull = packScaledX(testRawCols, testIndices.length);

    const testSubjectIds = subjectIdName && testSrc.stringCols[subjectIdName]
      ? testIndices.map((i) => testSrc.stringCols[subjectIdName][i])
      : testIndices.map((i) => `row_${i + 1}`);
    const testPrimaryX = Array.from(testRawCols[0]);
    const testBatchDisplay = testIndices.map((_, pos) => (
      B > 0 ? batchNames.map((_, d) => testBatchCols[d][pos]) : []
    ));
    const testBatchKeysFull = B > 0
      ? testBatchDisplay.map((vals) => vals.join('\u0000'))
      : null;

    self.postMessage({
      type: 'init',
      meta: {
        nTrainTotal: trainIndices.length,
        nTestTotal: testIndices.length,
        excludedUnseenCount,
        covariateNames,
        batchNames,
        beMaps,
        batchLevelCounts,
        inscalers: inscalersJson,
        covariateMeans,
        P,
        trainPrimaryRange: [inscalers[0].min, inscalers[0].max],
        testSubjectIds,
        testPrimaryX,
        testBatchDisplay,
        splitMode: hasSeparateTest ? 'separate' : splitMode,
        seed: seed ?? 42,
      },
    });

    const total = responseNames.length;
    for (let idx = 0; idx < total; idx++) {
      const responseName = responseNames[idx];
      const t0 = performance.now();
      try {
        const trainYAll = trainSrc.numericCols[responseName];
        const testYAll = testSrc.numericCols[responseName];

        // Per-IDP missing-value filtering
        const trKeep = [];
        for (let i = 0; i < trainIndices.length; i++) {
          if (Number.isFinite(trainYAll[trainIndices[i]])) trKeep.push(i);
        }
        let teKeep = [];
        for (let i = 0; i < testIndices.length; i++) {
          if (Number.isFinite(testYAll[testIndices[i]])) teKeep.push(i);
        }

        if (trKeep.length < 5 || teKeep.length < 1) {
          self.postMessage({
            type: 'idp-result',
            index: idx,
            total,
            responseName,
            skipped: true,
            skipReason: `Insufficient finite observations (train=${trKeep.length}, test=${teKeep.length}).`,
            elapsedMs: performance.now() - t0,
          });
          continue;
        }

        // Per-IDP unseen batch-level check after dropping missing training Y values (H3 fix)
        let idpExcludedUnseen = 0;
        let presentTrainBatchCodes = null;
        if (usesBatchEffects) {
          const presentPerDim = batchNames.map(() => new Set());
          for (let i = 0; i < trKeep.length; i++) {
            const k = trKeep[i];
            for (let d = 0; d < B; d++) {
              presentPerDim[d].add(trainBeUse[k * B + d]);
            }
          }
          presentTrainBatchCodes = presentPerDim.map((s) => [...s]);

          const missingMap = new Map();
          const badTestPositions = new Set();
          for (let i = 0; i < teKeep.length; i++) {
            const k = teKeep[i];
            for (let d = 0; d < B; d++) {
              const code = testBeFull[k * B + d];
              if (!presentPerDim[d].has(code)) {
                badTestPositions.add(i);
                const label = testBatchDisplay[k][d];
                const key = `${batchNames[d]}="${label}"`;
                missingMap.set(key, (missingMap.get(key) ?? 0) + 1);
              }
            }
          }

          if (badTestPositions.size > 0) {
            if (!excludeUnseenBatchLevels) {
              const desc = [...missingMap.entries()].slice(0, 4).map(([k, n]) => `${k} (${n})`).join(', ');
              self.postMessage({
                type: 'idp-result',
                index: idx,
                total,
                responseName,
                skipped: true,
                skipReason: `Missing training observations for test batch level(s): ${desc}. Enable "Exclude unseen test batch levels" to drop those test rows.`,
                elapsedMs: performance.now() - t0,
              });
              continue;
            }
            idpExcludedUnseen = badTestPositions.size;
            teKeep = teKeep.filter((_, i) => !badTestPositions.has(i));
            if (teKeep.length < 1) {
              self.postMessage({
                type: 'idp-result',
                index: idx,
                total,
                responseName,
                skipped: true,
                skipReason: 'No test observations remain after excluding batch levels missing from training.',
                elapsedMs: performance.now() - t0,
              });
              continue;
            }
          }
        }

        let trX = trainXFull;
        let trBe = trainBeUse;
        const trY = new Float64Array(trKeep.length);
        if (trKeep.length === trainIndices.length) {
          for (let i = 0; i < trKeep.length; i++) trY[i] = trainYAll[trainIndices[i]];
        } else {
          trX = new Float64Array(trKeep.length * P);
          trBe = B > 0 ? new Int32Array(trKeep.length * B) : null;
          for (let i = 0; i < trKeep.length; i++) {
            const k = trKeep[i];
            trY[i] = trainYAll[trainIndices[k]];
            for (let p = 0; p < P; p++) trX[i * P + p] = trainXFull[k * P + p];
            if (trBe) {
              for (let d = 0; d < B; d++) trBe[i * B + d] = trainBeUse[k * B + d];
            }
          }
        }

        let teX = testXFull;
        let teBe = testBeFull;
        const teY = new Float64Array(teKeep.length);
        let teBatchKeys = testBatchKeysFull;
        if (teKeep.length === testIndices.length) {
          for (let i = 0; i < teKeep.length; i++) teY[i] = testYAll[testIndices[i]];
        } else {
          teX = new Float64Array(teKeep.length * P);
          teBe = B > 0 ? new Int32Array(teKeep.length * B) : null;
          teBatchKeys = B > 0 ? teKeep.map((k) => testBatchKeysFull[k]) : null;
          for (let i = 0; i < teKeep.length; i++) {
            const k = teKeep[i];
            teY[i] = testYAll[testIndices[k]];
            for (let p = 0; p < P; p++) teX[i * P + p] = testXFull[k * P + p];
            if (teBe) {
              for (let d = 0; d < B; d++) teBe[i * B + d] = testBeFull[k * B + d];
            }
          }
        }

        const res = fitPredictResponse({
          responseName,
          trainX: trX,
          nTrain: trKeep.length,
          P,
          trainBe: trBe,
          trainY: trY,
          testX: teX,
          nTest: teKeep.length,
          testBe: teBe,
          testY: teY,
          testBatchKeys: teBatchKeys,
          batchLevelCounts,
          inscalers,
          outscalerType,
          blrOptions,
        });

        if (res.skipped) {
          self.postMessage({
            type: 'idp-result',
            index: idx,
            total,
            responseName,
            skipped: true,
            skipReason: res.skipReason,
            elapsedMs: performance.now() - t0,
          });
          continue;
        }

        self.postMessage({
          type: 'idp-result',
          index: idx,
          total,
          responseName,
          skipped: false,
          nTrain: res.nTrain,
          nTest: res.nTest,
          excludedUnseenForIdp: idpExcludedUnseen,
          presentTrainBatchCodes,
          testKeepPositions: teKeep,
          y: Array.from(teY),
          z: Array.from(res.z),
          yhat: Array.from(res.yhat),
          s2: Array.from(res.s2),
          centileLevels: res.centileLevels,
          centiles: res.centiles.map((c) => Array.from(c)),
          extrapolated: Array.from(res.extrapolated),
          extrapolatedCount: res.extrapolatedCount,
          metrics: res.metrics,
          modelSummary: res.modelSummary,
          choleskyL: Array.from(res.blr.L),
          outscaler: res.outscaler.toJSON(),
          elapsedMs: performance.now() - t0,
        });
      } catch (err) {
        self.postMessage({
          type: 'idp-result',
          index: idx,
          total,
          responseName,
          skipped: true,
          skipReason: err instanceof Error ? err.message : String(err),
          elapsedMs: performance.now() - t0,
        });
      }
    }

    self.postMessage({ type: 'done', total });
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
