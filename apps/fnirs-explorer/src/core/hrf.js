// Event-locked Hemodynamic Response Function (HRF) block averaging.
// Matches mne.Epochs(..., baseline=(baselineStartSec, 0.0)).average() with exact
// round-half-to-even sample indexing and trial-level spatial grand-average SEM.

export function roundHalfToEven(x) {
  if (!Number.isFinite(x)) return NaN;
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

export function computeHrfByCondition({
  hbo,
  hbr,
  hbt,
  pairs,
  isShort,
  qcStatus,
  events,
  timeSec,
  sfreq,
  epochStartSec = -2,
  epochEndSec = 15,
  baselineStartSec = -2,
  taskWindowStartSec = 3,
  taskWindowEndSec = 10,
}) {
  const nPairs = pairs.length;
  const nSamples = timeSec.length;
  const t0 = timeSec[0];

  // Inclusive sample offsets matching MNE Epochs: kStart..kEnd
  const kStart = roundHalfToEven(epochStartSec * sfreq);
  const kEnd = roundHalfToEven(epochEndSec * sfreq);
  if (kEnd <= kStart) {
    throw new Error(`Invalid epoch window [${epochStartSec}, ${epochEndSec}] s at ${sfreq.toFixed(2)} Hz.`);
  }
  const warnings = [];
  const epLen = kEnd - kStart + 1;
  const timesRelSec = new Float64Array(epLen);
  const baselineIndices = [];
  const taskIndices = [];
  for (let i = 0; i < epLen; i += 1) {
    const tRel = (kStart + i) / sfreq;
    timesRelSec[i] = tRel;
    if (tRel >= baselineStartSec - 1e-12 && tRel <= 1e-12) {
      baselineIndices.push(i);
    }
    if (tRel >= taskWindowStartSec - 1e-12 && tRel <= taskWindowEndSec + 1e-12) {
      taskIndices.push(i);
    }
  }
  if (taskIndices.length === 0) {
    warnings.push(
      `Task summary window [${taskWindowStartSec}, ${taskWindowEndSec}] s has no samples inside epoch [${epochStartSec}, ${epochEndSec}] s; task summary metrics are unavailable.`
    );
  }

  // Group events by condition (preserve insertion order; exclude negative/non-finite amplitude from averaging)
  const byCondition = new Map();
  for (const ev of events) {
    if (!Number.isFinite(ev.onsetSec) || !Number.isFinite(ev.amplitude) || ev.amplitude < 0) continue;
    if (!byCondition.has(ev.condition)) byCondition.set(ev.condition, []);
    byCondition.get(ev.condition).push(ev);
  }

  const goodLongIndices = [];
  for (let p = 0; p < nPairs; p += 1) {
    if (!isShort[p] && qcStatus[p] === "good") goodLongIndices.push(p);
  }

  const conditions = [];
  const resultsByCondition = {};

  for (const [condition, condEvents] of byCondition.entries()) {
    const keptOnsetIdx = [];
    let droppedCount = 0;
    for (const ev of condEvents) {
      const center = roundHalfToEven((ev.onsetSec - t0) * sfreq);
      if (center + kStart >= 0 && center + kEnd < nSamples) {
        keptOnsetIdx.push(center);
      } else {
        droppedCount += 1;
      }
    }
    const nTrials = keptOnsetIdx.length;
    conditions.push(condition);

    if (nTrials === 0) {
      resultsByCondition[condition] = {
        condition,
        nTrials: 0,
        nDropped: droppedCount,
        timesRelSec: Array.from(timesRelSec),
        channels: pairs.map((pair, p) => ({
          id: pair.id,
          isShort: isShort[p],
          qc: qcStatus[p],
          meanHbo: null,
          meanHbr: null,
          meanHbt: null,
          semHbo: null,
          semHbr: null,
          semHbt: null,
          taskMeanHbo: null,
          taskMeanHbr: null,
          taskMeanHbt: null,
          peakHbo: null,
          peakTimeSec: null,
          tStatHbo: null,
        })),
        grandAverage: null,
      };
      continue;
    }

    // Per-channel epoch averaging and trial-level spatial grand average (over good long channels)
    const trialGrandO = goodLongIndices.length > 0 ? Array.from({ length: nTrials }, () => new Float64Array(epLen)) : null;
    const trialGrandR = goodLongIndices.length > 0 ? Array.from({ length: nTrials }, () => new Float64Array(epLen)) : null;
    const trialGrandT = goodLongIndices.length > 0 ? Array.from({ length: nTrials }, () => new Float64Array(epLen)) : null;
    const isGoodLongMask = new Uint8Array(nPairs);
    for (const p of goodLongIndices) isGoodLongMask[p] = 1;

    const channelResults = new Array(nPairs);
    const epO = new Float64Array(epLen);
    const epR = new Float64Array(epLen);
    const epT = new Float64Array(epLen);

    for (let p = 0; p < nPairs; p += 1) {
      const sumO = new Float64Array(epLen);
      const sumR = new Float64Array(epLen);
      const sumT = new Float64Array(epLen);
      const sumSqO = new Float64Array(epLen);
      const sumSqR = new Float64Array(epLen);
      const sumSqT = new Float64Array(epLen);
      const trialTaskO = new Float64Array(nTrials);

      const sigO = hbo[p];
      const sigR = hbr[p];
      const sigT = hbt[p];
      const contribGrand = isGoodLongMask[p] === 1;

      for (let tr = 0; tr < nTrials; tr += 1) {
        const start = keptOnsetIdx[tr] + kStart;
        let baseO = 0;
        let baseR = 0;
        let baseT = 0;
        if (baselineIndices.length > 0) {
          for (let bi = 0; bi < baselineIndices.length; bi += 1) {
            const idx = start + baselineIndices[bi];
            baseO += sigO[idx];
            baseR += sigR[idx];
            baseT += sigT[idx];
          }
          baseO /= baselineIndices.length;
          baseR /= baselineIndices.length;
          baseT /= baselineIndices.length;
        }

        for (let i = 0; i < epLen; i += 1) {
          const idx = start + i;
          const vo = sigO[idx] - baseO;
          const vr = sigR[idx] - baseR;
          const vt = sigT[idx] - baseT;
          epO[i] = vo;
          epR[i] = vr;
          epT[i] = vt;
          sumO[i] += vo;
          sumR[i] += vr;
          sumT[i] += vt;
          sumSqO[i] += vo * vo;
          sumSqR[i] += vr * vr;
          sumSqT[i] += vt * vt;
          if (contribGrand) {
            trialGrandO[tr][i] += vo;
            trialGrandR[tr][i] += vr;
            trialGrandT[tr][i] += vt;
          }
        }

        if (taskIndices.length > 0) {
          let tSum = 0;
          for (let ti = 0; ti < taskIndices.length; ti += 1) {
            tSum += epO[taskIndices[ti]];
          }
          trialTaskO[tr] = tSum / taskIndices.length;
        }
      }

      const meanO = new Float64Array(epLen);
      const meanR = new Float64Array(epLen);
      const meanT = new Float64Array(epLen);
      const semO = nTrials >= 2 ? new Float64Array(epLen) : null;
      const semR = nTrials >= 2 ? new Float64Array(epLen) : null;
      const semT = nTrials >= 2 ? new Float64Array(epLen) : null;

      for (let i = 0; i < epLen; i += 1) {
        const mo = sumO[i] / nTrials;
        const mr = sumR[i] / nTrials;
        const mt = sumT[i] / nTrials;
        meanO[i] = mo;
        meanR[i] = mr;
        meanT[i] = mt;
        if (nTrials >= 2) {
          const varO = Math.max(0, (sumSqO[i] - nTrials * mo * mo) / (nTrials - 1));
          const varR = Math.max(0, (sumSqR[i] - nTrials * mr * mr) / (nTrials - 1));
          const varT = Math.max(0, (sumSqT[i] - nTrials * mt * mt) / (nTrials - 1));
          semO[i] = Math.sqrt(varO / nTrials);
          semR[i] = Math.sqrt(varR / nTrials);
          semT[i] = Math.sqrt(varT / nTrials);
        }
      }

      let taskMeanHbo = null;
      let taskMeanHbr = null;
      let taskMeanHbt = null;
      let peakHbo = null;
      let peakTimeSec = null;
      let tStatHbo = null;

      if (taskIndices.length > 0) {
        let sO = 0;
        let sR = 0;
        let sT = 0;
        let maxO = -Infinity;
        let maxIdx = taskIndices[0];
        for (const ti of taskIndices) {
          sO += meanO[ti];
          sR += meanR[ti];
          sT += meanT[ti];
          if (meanO[ti] > maxO) {
            maxO = meanO[ti];
            maxIdx = ti;
          }
        }
        taskMeanHbo = sO / taskIndices.length;
        taskMeanHbr = sR / taskIndices.length;
        taskMeanHbt = sT / taskIndices.length;
        peakHbo = maxO;
        peakTimeSec = timesRelSec[maxIdx];

        if (nTrials >= 2) {
          let trMean = 0;
          for (let tr = 0; tr < nTrials; tr += 1) trMean += trialTaskO[tr];
          trMean /= nTrials;
          let trVar = 0;
          for (let tr = 0; tr < nTrials; tr += 1) {
            const d = trialTaskO[tr] - trMean;
            trVar += d * d;
          }
          trVar /= nTrials - 1;
          const se = Math.sqrt(trVar / nTrials);
          tStatHbo = se > 0 ? trMean / se : null;
        }
      }

      channelResults[p] = {
        id: pairs[p].id,
        isShort: isShort[p],
        qc: qcStatus[p],
        meanHbo: Array.from(meanO),
        meanHbr: Array.from(meanR),
        meanHbt: Array.from(meanT),
        semHbo: semO ? Array.from(semO) : null,
        semHbr: semR ? Array.from(semR) : null,
        semHbt: semT ? Array.from(semT) : null,
        taskMeanHbo,
        taskMeanHbr,
        taskMeanHbt,
        peakHbo,
        peakTimeSec,
        tStatHbo,
      };
    }

    // Grand average & SEM across trial-level spatial means (good long channels only)
    let grandAverage = null;
    if (goodLongIndices.length > 0 && trialGrandO) {
      const invCh = 1 / goodLongIndices.length;
      for (let tr = 0; tr < nTrials; tr += 1) {
        for (let i = 0; i < epLen; i += 1) {
          trialGrandO[tr][i] *= invCh;
          trialGrandR[tr][i] *= invCh;
          trialGrandT[tr][i] *= invCh;
        }
      }
      const gMeanO = new Float64Array(epLen);
      const gMeanR = new Float64Array(epLen);
      const gMeanT = new Float64Array(epLen);
      const gSemO = nTrials >= 2 ? new Float64Array(epLen) : null;
      const gSemR = nTrials >= 2 ? new Float64Array(epLen) : null;
      const gSemT = nTrials >= 2 ? new Float64Array(epLen) : null;

      for (let i = 0; i < epLen; i += 1) {
        let sO = 0;
        let sR = 0;
        let sT = 0;
        for (let tr = 0; tr < nTrials; tr += 1) {
          sO += trialGrandO[tr][i];
          sR += trialGrandR[tr][i];
          sT += trialGrandT[tr][i];
        }
        const mO = sO / nTrials;
        const mR = sR / nTrials;
        const mT = sT / nTrials;
        gMeanO[i] = mO;
        gMeanR[i] = mR;
        gMeanT[i] = mT;
        if (nTrials >= 2) {
          let vO = 0;
          let vR = 0;
          let vT = 0;
          for (let tr = 0; tr < nTrials; tr += 1) {
            const dO = trialGrandO[tr][i] - mO;
            const dR = trialGrandR[tr][i] - mR;
            const dT = trialGrandT[tr][i] - mT;
            vO += dO * dO;
            vR += dR * dR;
            vT += dT * dT;
          }
          gSemO[i] = Math.sqrt(vO / (nTrials - 1) / nTrials);
          gSemR[i] = Math.sqrt(vR / (nTrials - 1) / nTrials);
          gSemT[i] = Math.sqrt(vT / (nTrials - 1) / nTrials);
        }
      }

      let taskMeanHbo = null;
      let taskMeanHbr = null;
      let taskMeanHbt = null;
      if (taskIndices.length > 0) {
        let sO = 0;
        let sR = 0;
        let sT = 0;
        for (const ti of taskIndices) {
          sO += gMeanO[ti];
          sR += gMeanR[ti];
          sT += gMeanT[ti];
        }
        taskMeanHbo = sO / taskIndices.length;
        taskMeanHbr = sR / taskIndices.length;
        taskMeanHbt = sT / taskIndices.length;
      }

      grandAverage = {
        channelCount: goodLongIndices.length,
        meanHbo: Array.from(gMeanO),
        meanHbr: Array.from(gMeanR),
        meanHbt: Array.from(gMeanT),
        semHbo: gSemO ? Array.from(gSemO) : null,
        semHbr: gSemR ? Array.from(gSemR) : null,
        semHbt: gSemT ? Array.from(gSemT) : null,
        taskMeanHbo,
        taskMeanHbr,
        taskMeanHbt,
      };
    }

    resultsByCondition[condition] = {
      condition,
      nTrials,
      nDropped: droppedCount,
      timesRelSec: Array.from(timesRelSec),
      channels: channelResults,
      grandAverage,
    };
  }

  return {
    conditions,
    timesRelSec: Array.from(timesRelSec),
    resultsByCondition,
    warnings,
  };
}
