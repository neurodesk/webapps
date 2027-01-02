// Automatic R^2 tail threshold via 2-component 1D Gaussian Mixture Model.
// Matches cvnlab/GLMsingle v1.2.0: glmsingle/gmm/findtailthreshold.py & utils/robustrange.py.

const TWO_PI = 2 * Math.PI;

/**
 * Linear-interpolated percentile matching numpy.percentile (default method='linear').
 */
export function percentileSorted(sorted, pct) {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const pos = (pct / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

export function percentile(values, pct) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  if (finite.length === 0) return Number.NaN;
  finite.sort((a, b) => a - b);
  return percentileSorted(finite, pct);
}

/**
 * Matches glmsingle/utils/robustrange.py.
 */
export function robustRange(values, depth = 0) {
  const arr = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) arr.push(values[i]);
  }
  if (arr.length === 0) return [0, 1];
  arr.sort((a, b) => a - b);
  const absmn = arr[0];
  const absmx = arr[arr.length - 1];
  if (absmn === absmx || depth >= 16) return [absmn, absmx];

  const p01 = percentileSorted(arr, 0.1);
  const p10 = percentileSorted(arr, 10);
  const p50 = percentileSorted(arr, 50);
  const p90 = percentileSorted(arr, 90);
  const p999 = percentileSorted(arr, 99.9);

  const pmn = p50 - 5 * (p50 - p10);
  const pmx = p50 + 5 * (p90 - p50);

  let rerun = false;
  let finalmx = absmx;
  let finalmn = absmn;
  let next = arr;

  if (p999 <= pmx) {
    finalmx = absmx <= p50 + 1.1 * (p999 - p50) ? absmx : p999;
  } else {
    rerun = true;
    next = next.filter((v) => v <= pmx);
  }

  if (p01 >= pmn) {
    finalmn = absmn >= p50 - 1.1 * (p50 - p01) ? absmn : p01;
  } else {
    rerun = true;
    next = next.filter((v) => v >= pmn);
  }

  if (rerun && next.length > 0 && next.length < arr.length) {
    return robustRange(next, depth + 1);
  }
  return [finalmn, finalmx];
}

function fit1dGmmTwoComponents(data, initMeans, maxIter = 200, tol = 1e-10, regCovar = 1e-9) {
  const n = data.length;
  let w0 = 0.5;
  let w1 = 0.5;
  let m0 = initMeans[0];
  let m1 = initMeans[1];

  // Initial variance from partition around midpoint
  const mid = 0.5 * (m0 + m1);
  let s0 = 0;
  let c0 = 0;
  let s1 = 0;
  let c1 = 0;
  for (let i = 0; i < n; i++) {
    const x = data[i];
    if (x <= mid) {
      s0 += (x - m0) * (x - m0);
      c0++;
    } else {
      s1 += (x - m1) * (x - m1);
      c1++;
    }
  }
  let v0 = Math.max(regCovar, c0 > 1 ? s0 / c0 : 1);
  let v1 = Math.max(regCovar, c1 > 1 ? s1 / c1 : 1);

  let prevLowerBound = Number.NEGATIVE_INFINITY;
  for (let iter = 0; iter < maxIter; iter++) {
    const logW0 = Math.log(Math.max(w0, 1e-300));
    const logW1 = Math.log(Math.max(w1, 1e-300));
    const logNorm0 = -0.5 * Math.log(TWO_PI * v0);
    const logNorm1 = -0.5 * Math.log(TWO_PI * v1);
    const inv2v0 = 0.5 / v0;
    const inv2v1 = 0.5 / v1;

    let nk0 = 0;
    let nk1 = 0;
    let sum0 = 0;
    let sum1 = 0;
    let sumSq0 = 0;
    let sumSq1 = 0;
    let totalLogLik = 0;

    for (let i = 0; i < n; i++) {
      const x = data[i];
      const d0 = x - m0;
      const d1 = x - m1;
      const lp0 = logW0 + logNorm0 - d0 * d0 * inv2v0;
      const lp1 = logW1 + logNorm1 - d1 * d1 * inv2v1;
      const mx = lp0 > lp1 ? lp0 : lp1;
      const e0 = Math.exp(lp0 - mx);
      const e1 = Math.exp(lp1 - mx);
      const denom = e0 + e1;
      const r0 = e0 / denom;
      const r1 = e1 / denom;
      totalLogLik += mx + Math.log(denom);

      nk0 += r0;
      nk1 += r1;
      sum0 += r0 * x;
      sum1 += r1 * x;
      sumSq0 += r0 * x * x;
      sumSq1 += r1 * x * x;
    }

    const avgLogLik = totalLogLik / n;
    if (nk0 <= 1e-12 || nk1 <= 1e-12) {
      return { logLik: Number.NEGATIVE_INFINITY, weights: [w0, w1], means: [m0, m1], vars: [v0, v1] };
    }

    w0 = nk0 / n;
    w1 = nk1 / n;
    m0 = sum0 / nk0;
    m1 = sum1 / nk1;
    v0 = Math.max(regCovar, sumSq0 / nk0 - m0 * m0);
    v1 = Math.max(regCovar, sumSq1 / nk1 - m1 * m1);

    if (Math.abs(avgLogLik - prevLowerBound) < tol) {
      prevLowerBound = avgLogLik;
      break;
    }
    prevLowerBound = avgLogLik;
  }

  return { logLik: prevLowerBound, weights: [w0, w1], means: [m0, m1], vars: [v0, v1] };
}

/**
 * Matches glmsingle/gmm/findtailthreshold.py:
 * fits a 2-component 1D GMM and finds the 50/50 posterior crossing on the right tail.
 */
export function findTailThreshold(values) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  if (finite.length < 4) {
    return { threshold: 0, means: [0, 0], sds: [0, 0] };
  }

  // Deterministic stride subsampling if > 1,000,000 values (matching maxsz = 1e6)
  let sample = finite;
  const maxSz = 1_000_000;
  if (finite.length > maxSz) {
    const stride = finite.length / maxSz;
    sample = new Array(maxSz);
    for (let i = 0; i < maxSz; i++) sample[i] = finite[Math.floor(i * stride)];
  }

  const sorted = Float64Array.from(sample).sort();
  const minVal = sorted[0];
  const maxVal = sorted[sorted.length - 1];
  if (minVal === maxVal) {
    return { threshold: minVal, means: [minVal, minVal], sds: [0, 0] };
  }

  // Deterministic multi-start initializations spanning quantile pairs (equivalent to 3 restarts).
  const starts = [
    [percentileSorted(sorted, 25), percentileSorted(sorted, 75)],
    [percentileSorted(sorted, 10), percentileSorted(sorted, 90)],
    [percentileSorted(sorted, 50), percentileSorted(sorted, 95)],
  ];
  let best = null;
  for (const initMeans of starts) {
    if (initMeans[0] === initMeans[1]) continue;
    const fit = fit1dGmmTwoComponents(sorted, initMeans, 200, 1e-10, 1e-9);
    if (!best || fit.logLik > best.logLik) best = fit;
  }
  if (!best || !Number.isFinite(best.logLik)) {
    const med = percentileSorted(sorted, 50);
    return { threshold: med, means: [med, maxVal], sds: [0, 0] };
  }

  const rng = robustRange(sorted);
  rng[0] = Math.min(rng[0], best.means[0], best.means[1]);
  rng[1] = Math.max(rng[1], best.means[0], best.means[1]);

  const nPrecision = 500;
  const allvals = new Float64Array(nPrecision);
  const step = (rng[1] - rng[0]) / (nPrecision - 1);
  for (let i = 0; i < nPrecision; i++) allvals[i] = rng[0] + i * step;

  const logW0 = Math.log(Math.max(best.weights[0], 1e-300));
  const logW1 = Math.log(Math.max(best.weights[1], 1e-300));
  const logNorm0 = -0.5 * Math.log(TWO_PI * best.vars[0]);
  const logNorm1 = -0.5 * Math.log(TWO_PI * best.vars[1]);
  const inv2v0 = 0.5 / best.vars[0];
  const inv2v1 = 0.5 / best.vars[1];

  const post0 = new Float64Array(nPrecision);
  const post1 = new Float64Array(nPrecision);
  for (let i = 0; i < nPrecision; i++) {
    const x = allvals[i];
    const d0 = x - best.means[0];
    const d1 = x - best.means[1];
    const lp0 = logW0 + logNorm0 - d0 * d0 * inv2v0;
    const lp1 = logW1 + logNorm1 - d1 * d1 * inv2v1;
    const mx = lp0 > lp1 ? lp0 : lp1;
    const e0 = Math.exp(lp0 - mx);
    const e1 = Math.exp(lp1 - mx);
    post0[i] = e0 / (e0 + e1);
    post1[i] = e1 / (e0 + e1);
  }

  const targetPost = post0[nPrecision - 1] > 0.5 ? post0 : post1;
  let ix = 0;
  for (let i = nPrecision - 1; i >= 0; i--) {
    ix = i;
    if (targetPost[i] <= 0.5) break;
  }

  let means = [best.means[0], best.means[1]];
  let sds = [Math.sqrt(best.vars[0]), Math.sqrt(best.vars[1])];
  if (means[1] < means[0]) {
    means = [means[1], means[0]];
    sds = [sds[1], sds[0]];
  }

  return { threshold: allvals[ix], means, sds };
}
