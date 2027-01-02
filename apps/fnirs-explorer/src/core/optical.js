// Optical density conversion matching mne.preprocessing.nirs.optical_density.
// Exact parity on positive finite CW intensities; explicit recovery policy on non-positive samples.

export function computeOpticalDensity(pairs) {
  const warnings = [];
  const nPairs = pairs.length;
  const odPairs = new Array(nPairs);
  const channelFinite = new Array(nPairs);
  const channelZero = new Array(nPairs);
  const channelFlat = new Array(nPairs);
  const rawCvPct = new Float64Array(nPairs);

  // Pass 1: inspect finiteness, non-zero validity, and non-positive intensity recovery
  let anyNonPositive = false;
  let globalMinPos = Infinity;

  for (let p = 0; p < nPairs; p += 1) {
    const [r1, r2] = pairs[p].raw;
    let finite = true;
    let maxAbs1 = 0;
    let maxAbs2 = 0;
    for (let i = 0; i < r1.length; i += 1) {
      const a = r1[i];
      const b = r2[i];
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        finite = false;
        break;
      }
      const aa = Math.abs(a);
      const ab = Math.abs(b);
      if (aa > maxAbs1) maxAbs1 = aa;
      if (ab > maxAbs2) maxAbs2 = ab;
    }
    channelFinite[p] = finite;
    channelZero[p] = !finite || maxAbs1 === 0 || maxAbs2 === 0;
    if (channelZero[p]) continue;

    for (const ch of [r1, r2]) {
      let chMin = Infinity;
      let chNonPos = false;
      for (let i = 0; i < ch.length; i += 1) {
        const v = ch[i];
        if (v <= 0) chNonPos = true;
        const av = Math.abs(v);
        if (av < chMin) chMin = av;
      }
      if (chNonPos) anyNonPositive = true;
      // Match MNE's exact `min(min_, ch.min() or min_)` rule on non-zero channel minima
      if (chMin > 0 && chMin < globalMinPos) globalMinPos = chMin;
    }
  }

  // Fallback positive floor if every channel contained an exact zero
  if (anyNonPositive && !Number.isFinite(globalMinPos)) {
    for (let p = 0; p < nPairs; p += 1) {
      if (channelZero[p]) continue;
      for (const ch of pairs[p].raw) {
        for (let i = 0; i < ch.length; i += 1) {
          const av = Math.abs(ch[i]);
          if (av > 0 && av < globalMinPos) globalMinPos = av;
        }
      }
    }
  }

  if (anyNonPositive) {
    warnings.push(
      "Non-positive CW intensities encountered; replaced with |x| and clamped below the positive floor before optical density conversion."
    );
  }

  // Pass 2: compute raw CV%, flat-signal flag, and optical density -ln(I / mean(I))
  for (let p = 0; p < nPairs; p += 1) {
    const n = pairs[p].raw[0].length;
    if (channelZero[p]) {
      odPairs[p] = [new Float64Array(n), new Float64Array(n)];
      channelFlat[p] = true;
      rawCvPct[p] = NaN;
      continue;
    }
    const pairOd = new Array(2);
    let maxCv = 0;
    let isFlat = false;
    for (let w = 0; w < 2; w += 1) {
      const src = pairs[p].raw[w];
      const work = new Float64Array(n);
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        let v = src[i];
        if (anyNonPositive) {
          v = Math.abs(v);
          if (v < globalMinPos) v = globalMinPos;
        }
        work[i] = v;
        sum += v;
      }
      const mean = sum / n;
      let varSum = 0;
      for (let i = 0; i < n; i += 1) {
        const d = work[i] - mean;
        varSum += d * d;
      }
      if (varSum === 0) isFlat = true;
      const cv = mean > 0 ? (100 * Math.sqrt(varSum / n)) / mean : NaN;
      if (Number.isFinite(cv) && cv > maxCv) maxCv = cv;

      const od = new Float64Array(n);
      for (let i = 0; i < n; i += 1) {
        od[i] = -Math.log(work[i] / mean);
      }
      pairOd[w] = od;
    }
    odPairs[p] = pairOd;
    channelFlat[p] = isFlat;
    rawCvPct[p] = maxCv;
  }

  return { odPairs, channelFinite, channelZero, channelFlat, rawCvPct, warnings };
}
