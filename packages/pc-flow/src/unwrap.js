import { buildTissueMask } from "./decode.js";

function medianValue(values) {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 === 1 ? values[mid] : 0.5 * (values[mid - 1] + values[mid]);
}

/**
 * 2D + temporal phase aliasing unwrapper for single-slice cine PC-MRI.
 *
 * Requires magnitude support and a known positive VENC.
 * 1. Restricts unwrapping to tissue pixels (magMean > magThreshFrac * P95).
 * 2. Selects a single global quiescent/end-diastolic anchor frame tAnchor by
 *    minimizing the spatial median of |v(t)| over pulsatile vascular pixels
 *    (temporal SD > 0.05 * VENC, falling back to all tissue pixels).
 * 3. Unwraps each tissue pixel temporally around the periodic cardiac cycle
 *    starting at tAnchor and checks periodic loop closure. Pixels failing loop
 *    closure are flagged and left unmodified rather than emitting a ramp.
 * 4. Resolves global 2*k*VENC offsets at tAnchor by 4-connected BFS seeded from
 *    static tissue pixels (temporal SD < 0.08 * VENC and |v(tAnchor)| < 0.25 * VENC),
 *    shifting each newly reached pixel's entire curve by 2*k*VENC to stay within
 *    ±VENC of its resolved neighbor at tAnchor.
 */
export function unwrapVelocity2D({
  velocity,
  magnitude,
  nx,
  ny,
  nt,
  vencCmS,
  magThreshFrac = 0.15,
  tissueInfo = null,
}) {
  if (!magnitude) {
    throw new Error("Phase aliasing unwrapping requires a magnitude/modulus series.");
  }
  if (!Number.isFinite(vencCmS) || vencCmS <= 0) {
    throw new Error("Phase aliasing unwrapping requires a positive VENC (cm/s).");
  }
  const nPix = nx * ny;
  const info = tissueInfo ?? buildTissueMask(magnitude, nx, ny, nt, magThreshFrac);
  const { tissueMask } = info;

  // Compute population temporal SD per pixel
  const tStd = new Float64Array(nPix);
  const activeIndices = [];
  const tissueIndices = [];
  const activeSdThresh = 0.05 * vencCmS;
  for (let i = 0; i < nPix; i++) {
    if (!tissueMask[i]) continue;
    tissueIndices.push(i);
    let mean = 0;
    for (let t = 0; t < nt; t++) mean += velocity[t * nPix + i];
    mean /= nt;
    let sumSq = 0;
    for (let t = 0; t < nt; t++) {
      const d = velocity[t * nPix + i] - mean;
      sumSq += d * d;
    }
    const sd = Math.sqrt(sumSq / nt);
    tStd[i] = sd;
    if (sd > activeSdThresh) activeIndices.push(i);
  }

  const anchorPool = activeIndices.length >= 10 ? activeIndices : tissueIndices;
  let tAnchor = 0;
  let bestEnergy = Infinity;
  if (anchorPool.length > 0) {
    const scratch = new Array(anchorPool.length);
    for (let t = 0; t < nt; t++) {
      const base = t * nPix;
      for (let j = 0; j < anchorPool.length; j++) {
        scratch[j] = Math.abs(velocity[base + anchorPool[j]]);
      }
      const energy = medianValue(scratch);
      if (energy < bestEnergy) {
        bestEnergy = energy;
        tAnchor = t;
      }
    }
  }

  const out = new Float64Array(velocity);
  const loopFailedMask = new Uint8Array(nPix);
  const unwrappedMask = new Uint8Array(nPix);
  const twoV = 2 * vencCmS;
  const seq = new Float64Array(nt);
  let loopFailedPixelCount = 0;

  // Step A: periodic temporal unwrapping from tAnchor
  for (let j = 0; j < tissueIndices.length; j++) {
    const i = tissueIndices[j];
    let cur = velocity[tAnchor * nPix + i];
    seq[tAnchor] = cur;
    let k = 0;
    for (let step = 1; step < nt; step++) {
      const t = (tAnchor + step) % nt;
      const raw = velocity[t * nPix + i];
      let cand = raw + k * twoV;
      let diff = cand - cur;
      while (diff > vencCmS) {
        k -= 1;
        cand -= twoV;
        diff = cand - cur;
      }
      while (diff < -vencCmS) {
        k += 1;
        cand += twoV;
        diff = cand - cur;
      }
      cur = cand;
      seq[t] = cur;
    }
    // Check periodic closure back to tAnchor
    let diffBack = velocity[tAnchor * nPix + i] + k * twoV - cur;
    while (diffBack > vencCmS) {
      k -= 1;
      diffBack -= twoV;
    }
    while (diffBack < -vencCmS) {
      k += 1;
      diffBack += twoV;
    }
    if (k !== 0) {
      loopFailedMask[i] = 1;
      loopFailedPixelCount++;
    } else {
      let minSeq = Infinity;
      let maxSeq = -Infinity;
      let maxAbsSeq = 0;
      let stepDiffSq = 0;
      for (let t = 0; t < nt; t++) {
        const sv = seq[t];
        const svNext = seq[(t + 1) % nt];
        if (sv < minSeq) minSeq = sv;
        if (sv > maxSeq) maxSeq = sv;
        const asv = Math.abs(sv);
        if (asv > maxAbsSeq) maxAbsSeq = asv;
        const d = svNext - sv;
        stepDiffSq += d * d;
      }
      const stepRms = Math.sqrt(stepDiffSq / nt);
      // Reject incoherent random-phase noise/ghosting: excessive excursion or >0.45*VENC RMS frame jumps
      if (maxSeq - minSeq > 3 * vencCmS || maxAbsSeq > 3.5 * vencCmS || stepRms > 0.45 * vencCmS) {
        loopFailedMask[i] = 1;
        loopFailedPixelCount++;
      } else {
        let changed = false;
        for (let t = 0; t < nt; t++) {
          const idx = t * nPix + i;
          if (Math.abs(seq[t] - velocity[idx]) > 1e-9) changed = true;
          out[idx] = seq[t];
        }
        if (changed) unwrappedMask[i] = 1;
      }
    }
  }

  // Step B: spatial consistency at tAnchor seeded from static tissue
  const visited = new Uint8Array(nPix);
  const queue = new Int32Array(nPix);
  let qHead = 0;
  let qTail = 0;
  const staticSdCap = 0.08 * vencCmS;
  const staticAnchorCap = 0.25 * vencCmS;
  const anchorBase = tAnchor * nPix;
  for (let j = 0; j < tissueIndices.length; j++) {
    const i = tissueIndices[j];
    if (loopFailedMask[i]) continue;
    if (tStd[i] < staticSdCap && Math.abs(out[anchorBase + i]) < staticAnchorCap) {
      visited[i] = 1;
      queue[qTail++] = i;
    }
  }
  const spatialSeedCount = qTail;

  while (qHead < qTail) {
    const ci = queue[qHead++];
    const cy = Math.floor(ci / nx);
    const cx = ci - cy * nx;
    const refV = out[anchorBase + ci];
    const neighbors = [
      cx > 0 ? ci - 1 : -1,
      cx + 1 < nx ? ci + 1 : -1,
      cy > 0 ? ci - nx : -1,
      cy + 1 < ny ? ci + nx : -1,
    ];
    for (let nIdx = 0; nIdx < 4; nIdx++) {
      const ni = neighbors[nIdx];
      if (ni < 0 || visited[ni] || !tissueMask[ni] || loopFailedMask[ni]) continue;
      visited[ni] = 1;
      const nv = out[anchorBase + ni];
      const shift = Math.round((refV - nv) / twoV);
      if (shift !== 0) {
        const delta = shift * twoV;
        for (let t = 0; t < nt; t++) {
          out[t * nPix + ni] += delta;
        }
        unwrappedMask[ni] = 1;
      }
      queue[qTail++] = ni;
    }
  }

  let unwrappedPixelCount = 0;
  for (let i = 0; i < nPix; i++) {
    if (unwrappedMask[i]) unwrappedPixelCount++;
  }

  return {
    velocity: out,
    loopFailedMask,
    unwrappedMask,
    spatialVisitedMask: visited,
    tissueMask,
    anchorFrame: tAnchor,
    unwrappedPixelCount,
    loopFailedPixelCount,
    spatialSeedCount,
  };
}
