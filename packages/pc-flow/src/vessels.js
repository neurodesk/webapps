import { buildTissueMask, floorPercentileSorted } from "./decode.js";

/**
 * Automatic sign-separated 8-connected multi-vessel lumen detector.
 *
 * Requires magnitude support so air noise pixels cannot form false vessels.
 * Partitions high-RMS velocity candidates by sign of mean velocity (vMean >= 0
 * vs vMean < 0) before connected-component labeling so adjacent arteries and
 * veins never merge.
 */
export function detectVessels({
  velocity,
  magnitude,
  nx,
  ny,
  nt,
  pixelAreaMm2,
  vencCmS = null,
  vesselThresholdPct = 15,
  minVesselAreaMm2 = 4,
  magThreshFrac = 0.15,
  maxVessels = 12,
  tissueInfo = null,
  loopFailedMask = null,
  maxTemporalRoughness = 1.05,
}) {
  if (!magnitude) {
    throw new Error("Automatic vessel detection requires a magnitude/modulus series.");
  }
  if (!Number.isFinite(vesselThresholdPct) || vesselThresholdPct <= 0 || vesselThresholdPct >= 100) {
    throw new Error("Vessel velocity threshold must be between 0 and 100%.");
  }
  if (!Number.isFinite(minVesselAreaMm2) || minVesselAreaMm2 <= 0) {
    throw new Error("Minimum vessel area must be a positive number in mm².");
  }

  const nPix = nx * ny;
  const info = tissueInfo ?? buildTissueMask(magnitude, nx, ny, nt, magThreshFrac);
  const { tissueMask } = info;

  const vMean = new Float64Array(nPix);
  const vRms = new Float64Array(nPix);
  const vRough = new Float64Array(nPix);
  const tissueRms = [];
  for (let i = 0; i < nPix; i++) {
    if (!tissueMask[i]) continue;
    let sum = 0;
    let sumSq = 0;
    let diffSq = 0;
    for (let t = 0; t < nt; t++) {
      const v = velocity[t * nPix + i];
      const vNext = velocity[((t + 1) % nt) * nPix + i];
      sum += v;
      sumSq += v * v;
      const d = vNext - v;
      diffSq += d * d;
    }
    vMean[i] = sum / nt;
    const rms = Math.sqrt(sumSq / nt);
    vRms[i] = rms;
    vRough[i] = rms > 1e-12 ? Math.sqrt(diffSq / nt) / rms : Infinity;
    if (rms > 1e-12) tissueRms.push(rms);
  }

  let refScale = Number.isFinite(vencCmS) && vencCmS > 0 ? vencCmS : 0;
  if (refScale <= 0) {
    tissueRms.sort((a, b) => a - b);
    refScale = floorPercentileSorted(tissueRms, 0.999);
  }
  const velThresholdCmS = (vesselThresholdPct / 100) * refScale;

  if (!Number.isFinite(velThresholdCmS) || velThresholdCmS <= 1e-6) {
    return {
      labelMask: new Uint16Array(nPix),
      labels: [],
      velThresholdCmS: 0,
      totalCandidatesFound: 0,
    };
  }

  const isCandidate = (idx) =>
    tissueMask[idx] &&
    !(loopFailedMask && loopFailedMask[idx]) &&
    vRms[idx] > 0 &&
    vRms[idx] >= velThresholdCmS &&
    vRough[idx] <= maxTemporalRoughness;

  const components = [];
  const visited = new Uint8Array(nPix);
  const queue = new Int32Array(nPix);

  for (const signPass of [1, -1]) {
    visited.fill(0);
    for (let start = 0; start < nPix; start++) {
      if (visited[start] || !isCandidate(start)) continue;
      const isPos = vMean[start] >= 0;
      if ((signPass === 1 && !isPos) || (signPass === -1 && isPos)) continue;

      let qHead = 0;
      let qTail = 0;
      visited[start] = 1;
      queue[qTail++] = start;
      const pixels = [];

      while (qHead < qTail) {
        const ci = queue[qHead++];
        pixels.push(ci);
        const cy = Math.floor(ci / nx);
        const cx = ci - cy * nx;
        for (let dy = -1; dy <= 1; dy++) {
          const nyi = cy + dy;
          if (nyi < 0 || nyi >= ny) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nxi = cx + dx;
            if (nxi < 0 || nxi >= nx) continue;
            const ni = nyi * nx + nxi;
            if (visited[ni] || !isCandidate(ni)) continue;
            const nPos = vMean[ni] >= 0;
            if ((signPass === 1 && !nPos) || (signPass === -1 && nPos)) continue;
            visited[ni] = 1;
            queue[qTail++] = ni;
          }
        }
      }

      const areaMm2 = pixels.length * pixelAreaMm2;
      if (areaMm2 < minVesselAreaMm2) continue;

      // Component-level temporal coherence check rejects incoherent ghosting/noise bands
      const compRough = pixels.map((idx) => vRough[idx]).sort((a, b) => a - b);
      const medRough = compRough[compRough.length >> 1];
      if (medRough > 0.85) continue;

      let sumFlow = 0;
      for (let t = 0; t < nt; t++) {
        const base = t * nPix;
        let frameSum = 0;
        for (let k = 0; k < pixels.length; k++) frameSum += velocity[base + pixels[k]];
        sumFlow += frameSum * pixelAreaMm2 * 0.6;
      }
      const meanFlowMlMin = sumFlow / nt;
      components.push({
        pixels,
        areaMm2,
        meanFlowMlMin,
        absMeanFlowMlMin: Math.abs(meanFlowMlMin),
        sign: signPass > 0 ? "positive" : "negative",
      });
    }
  }

  // Deterministic ranking: largest |Q_mean|, tie-break by area, then smallest pixel index
  components.sort((a, b) => {
    const df = b.absMeanFlowMlMin - a.absMeanFlowMlMin;
    if (Math.abs(df) > 1e-12) return df;
    const da = b.areaMm2 - a.areaMm2;
    if (Math.abs(da) > 1e-12) return da;
    return a.pixels[0] - b.pixels[0];
  });

  const kept = components.slice(0, maxVessels);
  const labelMask = new Uint16Array(nPix);
  const labels = [];
  for (let i = 0; i < kept.length; i++) {
    const id = i + 1;
    const comp = kept[i];
    for (let k = 0; k < comp.pixels.length; k++) {
      labelMask[comp.pixels[k]] = id;
    }
    labels.push({
      id,
      sign: comp.sign,
      pixelCount: comp.pixels.length,
      areaMm2: comp.areaMm2,
      meanFlowMlMin: comp.meanFlowMlMin,
    });
  }

  return {
    labelMask,
    labels,
    velThresholdCmS,
    totalCandidatesFound: components.length,
  };
}
