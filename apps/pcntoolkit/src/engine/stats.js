/**
 * Statistical distribution functions and hypothesis tests matching SciPy.
 */

const SQRT2 = Math.SQRT2;
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/**
 * Standard normal PDF.
 * @param {number} z
 * @returns {number}
 */
export function normPdf(z) {
  return INV_SQRT_2PI * Math.exp(-0.5 * z * z);
}

/**
 * Complementary error function erfc(x) using Cody's rational Chebyshev approximation
 * (SPECFUN/SLATEC DERFC, accurate to ~1e-15 across double precision).
 * @param {number} x
 * @returns {number}
 */
export function erfc(x) {
  if (Number.isNaN(x)) return NaN;
  if (x === 0) return 1;
  const ax = Math.abs(x);
  let res;
  if (ax <= 0.46875) {
    const ysq = ax * ax;
    const pNum = ((((0.18577770618460315 * ysq + 3.1611237438705655) * ysq + 113.86415415105016) * ysq + 377.485237685302) * ysq + 3209.3775891384694);
    const qDen = ((((1.0 * ysq + 23.60129095234412) * ysq + 244.02463793444417) * ysq + 1282.6165260773723) * ysq + 2844.236833439171);
    const erfVal = ax * (pNum / qDen);
    return x < 0 ? 1 + erfVal : 1 - erfVal;
  }
  if (ax <= 4.0) {
    const pNum = ((((((((2.1531153547440383e-8 * ax + 0.5641884969886701) * ax + 8.883149794388377) * ax + 66.11919063714163) * ax + 298.6351381974001) * ax + 881.952221241769) * ax + 1712.0476126340707) * ax + 2051.0783778260716) * ax + 1230.3393547979972);
    const qDen = ((((((((1.0 * ax + 15.744926110709835) * ax + 117.6939508913125) * ax + 537.1811018620099) * ax + 1621.3895745666903) * ax + 3290.7992357334597) * ax + 4362.619090143247) * ax + 3439.3676741437216) * ax + 1230.3393548037493);
    res = Math.exp(-ax * ax) * (pNum / qDen);
  } else if (ax < 26.543) {
    const ysq = 1 / (ax * ax);
    const pNum = (((((0.016315387137302097 * ysq + 0.30532663496123236) * ysq + 0.36034489994980445) * ysq + 0.12578172611122926) * ysq + 0.01608378514874228) * ysq + 0.0006587491615298378);
    const qDen = (((((1.0 * ysq + 2.568520192289822) * ysq + 1.8729528499234604) * ysq + 0.5279051029514285) * ysq + 0.06051834131244132) * ysq + 0.0023352049762686918);
    res = (Math.exp(-ax * ax) / ax) * (0.5641895835477563 - ysq * (pNum / qDen));
  } else {
    res = 0;
  }
  return x < 0 ? 2 - res : res;
}

/**
 * Standard normal CDF.
 * @param {number} z
 * @returns {number}
 */
export function normCdf(z) {
  return 0.5 * erfc(-z / SQRT2);
}

/**
 * Inverse standard normal CDF (percent point function), refined to ~1e-15 accuracy.
 * @param {number} p
 * @returns {number}
 */
export function normPpf(p) {
  if (p <= 0) return p === 0 ? -Infinity : NaN;
  if (p >= 1) return p === 1 ? Infinity : NaN;
  if (p === 0.5) return 0;

  // Acklam's initial rational approximation (~1.15e-9)
  const a1 = -39.69683028665376;
  const a2 = 220.9460984245205;
  const a3 = -275.9285104469687;
  const a4 = 138.357751867269;
  const a5 = -30.66479806614716;
  const a6 = 2.506628277459239;
  const b1 = -54.47609879822406;
  const b2 = 161.5858368580409;
  const b3 = -155.6989798598866;
  const b4 = 66.80131188771972;
  const b5 = -13.28068155288572;
  const c1 = -0.007784894002430293;
  const c2 = -0.3223964580411365;
  const c3 = -2.400758277161838;
  const c4 = -2.549732539343734;
  const c5 = 4.374664141464968;
  const c6 = 2.938163982698783;
  const d1 = 0.007784695709041462;
  const d2 = 0.3224671290700398;
  const d3 = 2.445134137142996;
  const d4 = 3.754408661907416;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let z;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    z = (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    z = (((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    z = -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }

  // Two Halley refinements for full float64 precision
  for (let i = 0; i < 2; i++) {
    const err = normCdf(z) - p;
    const pdf = normPdf(z);
    if (pdf === 0) break;
    const u = err / pdf;
    z -= u / (1 + 0.5 * z * u);
  }
  return z;
}

/**
 * Log-gamma function (Lanczos approximation).
 * @param {number} z
 * @returns {number}
 */
function logGamma(z) {
  const g = 7;
  const c = [
    0.9999999999998099,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    0.000009984369578019572,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) {
    x += c[i] / (zm + i);
  }
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

/**
 * Regularized incomplete beta function I_x(a, b) via Lentz continued fraction.
 */
function betainc(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) {
    return 1 - betainc(1 - x, b, a);
  }
  const lnBeta = logGamma(a) + logGamma(b) - logGamma(a + b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - lnBeta) / a;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < 1e-30) d = 1e-30;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 200; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    c = 1 + aa / c;
    if (Math.abs(c) < 1e-30) c = 1e-30;
    d = 1 / d;
    h *= d * c;
    aa = -((a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    c = 1 + aa / c;
    if (Math.abs(c) < 1e-30) c = 1e-30;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return front * h;
}

/**
 * Average ranks for Spearman correlation (handles ties identically to scipy.stats.rankdata).
 * @param {ArrayLike<number>} arr
 * @returns {Float64Array}
 */
function rankData(arr) {
  const n = arr.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  idx.sort((a, b) => arr[a] - arr[b]);
  const ranks = new Float64Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && arr[idx[j + 1]] === arr[idx[i]]) j++;
    const avgRank = 0.5 * (i + j) + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = avgRank;
    i = j + 1;
  }
  return ranks;
}

/**
 * Pearson correlation coefficient.
 * @param {ArrayLike<number>} x
 * @param {ArrayLike<number>} y
 * @returns {number}
 */
export function pearsonR(x, y) {
  const n = x.length;
  if (n < 2) return NaN;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  if (dx2 === 0 || dy2 === 0) return NaN;
  return Math.max(-1, Math.min(1, num / Math.sqrt(dx2 * dy2)));
}

/**
 * Spearman's rank correlation coefficient and two-sided p-value (matching scipy.stats.spearmanr).
 * @param {ArrayLike<number>} x
 * @param {ArrayLike<number>} y
 * @returns {{ rho: number, p: number }}
 */
export function spearmanRho(x, y) {
  const n = x.length;
  if (n < 3) return { rho: NaN, p: NaN };
  const rx = rankData(x);
  const ry = rankData(y);
  const rho = pearsonR(rx, ry);
  if (!Number.isFinite(rho)) return { rho: NaN, p: NaN };
  if (Math.abs(rho) >= 1) return { rho, p: 0 };
  const dof = n - 2;
  const t = rho * Math.sqrt(dof / (1 - rho * rho));
  const p = betainc(dof / (dof + t * t), 0.5 * dof, 0.5);
  return { rho, p };
}

/**
 * Adjusted (unbiased) sample skewness matching scipy.stats.skew(..., bias=False, nan_policy='omit').
 * @param {ArrayLike<number>} values
 * @returns {number}
 */
export function adjustedSkewness(values) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  const n = finite.length;
  if (n < 3) return NaN;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += finite[i];
  mean /= n;
  let m2 = 0;
  let m3 = 0;
  for (let i = 0; i < n; i++) {
    const d = finite[i] - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
  }
  m2 /= n;
  m3 /= n;
  if (m2 === 0) return NaN;
  const g1 = m3 / Math.pow(m2, 1.5);
  return (Math.sqrt(n * (n - 1)) / (n - 2)) * g1;
}

/**
 * Adjusted (unbiased) excess kurtosis (Fisher) matching scipy.stats.kurtosis(..., bias=False, nan_policy='omit').
 * @param {ArrayLike<number>} values
 * @returns {number}
 */
export function adjustedKurtosis(values) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  const n = finite.length;
  if (n < 4) return NaN;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += finite[i];
  mean /= n;
  let m2 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const d = finite[i] - mean;
    const d2 = d * d;
    m2 += d2;
    m4 += d2 * d2;
  }
  m2 /= n;
  m4 /= n;
  if (m2 === 0) return NaN;
  const g2 = m4 / (m2 * m2) - 3;
  return ((n - 1) / ((n - 2) * (n - 3))) * ((n + 1) * g2 + 6);
}

/**
 * Shapiro-Wilk W statistic (Royston 1992/1995 algorithm AS R94, matching scipy.stats.shapiro).
 * @param {ArrayLike<number>} values
 * @returns {number}
 */
export function shapiroWilkW(values) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) finite.push(values[i]);
  }
  const n = finite.length;
  if (n < 3) return NaN;
  finite.sort((a, b) => a - b);
  const range = finite[n - 1] - finite[0];
  if (range === 0) return 1;

  // Expected normal order statistics m_i
  const m = new Float64Array(n);
  let mNormSq = 0;
  for (let i = 0; i < n; i++) {
    const mi = normPpf((i + 1 - 0.375) / (n + 0.25));
    m[i] = mi;
    mNormSq += mi * mi;
  }
  const sqrtM = Math.sqrt(mNormSq);
  const u = 1 / Math.sqrt(n);

  // Polynomial coefficients from Royston (1992) AS R94
  const poly = (c, x) => {
    let r = c[c.length - 1];
    for (let i = c.length - 2; i >= 0; i--) r = r * x + c[i];
    return r;
  };
  const c1 = [0.0, 0.221157, -0.147981, -2.07119, 4.434685, -2.706056];
  const c2 = [0.0, 0.042981, -0.293762, -1.752461, 5.682633, -3.582633];

  const a = new Float64Array(n);
  const half = Math.floor(n / 2);
  if (n === 3) {
    a[n - 1] = Math.SQRT1_2;
    a[0] = -a[n - 1];
  } else {
    a[n - 1] = m[n - 1] / sqrtM + poly(c1, u);
    a[0] = -a[n - 1];
    let phi;
    let startIdx;
    if (n <= 5) {
      phi = (mNormSq - 2 * m[n - 1] * m[n - 1]) / (1 - 2 * a[n - 1] * a[n - 1]);
      startIdx = 1;
    } else {
      a[n - 2] = m[n - 2] / sqrtM + poly(c2, u);
      a[1] = -a[n - 2];
      phi = (mNormSq - 2 * m[n - 1] * m[n - 1] - 2 * m[n - 2] * m[n - 2]) /
        (1 - 2 * a[n - 1] * a[n - 1] - 2 * a[n - 2] * a[n - 2]);
      startIdx = 2;
    }
    const sqrtPhi = Math.sqrt(phi);
    for (let i = startIdx; i < half; i++) {
      const val = m[n - 1 - i] / sqrtPhi;
      a[n - 1 - i] = val;
      a[i] = -val;
    }
  }

  // Center x around mean for numerical stability
  let mean = 0;
  for (let i = 0; i < n; i++) mean += finite[i];
  mean /= n;
  let ss = 0;
  let num = 0;
  for (let i = 0; i < n; i++) {
    const d = finite[i] - mean;
    ss += d * d;
    num += a[i] * finite[i];
  }
  if (ss === 0) return 1;
  return Math.min(1, (num * num) / ss);
}
