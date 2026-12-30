// Cubic spline interpolation (not-a-knot, matching SciPy UnivariateSpline k=3, s=0),
// oversampled resampling (FastResampler), and FFT phase-shift time shifting
// (rapidtide.resample.timeshift). Pure ESM, zero DOM dependencies.

import { fft } from "./fft.js";

/**
 * Uniform-grid not-a-knot cubic spline interpolator for x_i = x0 + i * dx.
 * Exact O(n) tridiagonal solver matching SciPy UnivariateSpline(x, y, k=3, s=0).
 */
export class UniformCubicSpline {
  constructor(x0, dx, y) {
    const n = y.length;
    this.x0 = x0;
    this.dx = dx;
    this.n = n;
    this.y = Float64Array.from(y);
    this.c1 = new Float64Array(n);
    this.c2 = new Float64Array(n);
    this.c3 = new Float64Array(n);

    if (n <= 1) return;
    if (n === 2) {
      const slope = (y[1] - y[0]) / dx;
      this.c1[0] = slope;
      this.c1[1] = slope;
      return;
    }
    if (n === 3) {
      // Quadratic through 3 uniform points
      const d0 = (y[1] - y[0]) / dx;
      const d1 = (y[2] - y[1]) / dx;
      const a2 = (d1 - d0) / (2 * dx);
      this.c1[0] = d0 - a2 * dx;
      this.c2[0] = a2;
      this.c1[1] = d0 + a2 * dx;
      this.c2[1] = a2;
      return;
    }

    // Solve for slopes m_i = S'(x_i) on uniform grid with not-a-knot end conditions.
    // Interior equations (i = 1..n-2): m_{i-1} + 4 m_i + m_{i+1} = (3/dx) * (y_{i+1} - y_{i-1})
    // Not-a-knot at left (S''' continuous at x_1):
    //   m_0 + 2 m_1 = (1/dx) * (-2.5 y_0 + 2 y_1 + 0.5 y_2)  [derived from m_0 + 2 m_1 - m_2 eliminated]
    // Actually standard uniform not-a-knot:
    //   S'''_0 = S'''_1  <=>  m_0 + 2 m_1 = (1/(2 dx)) * (-5 y_0 + 4 y_1 + y_2) ... let's check:
    //   For f(x) = x^3 on x=0,1,2: y=[0,1,8], m=[0,3,12].
    //   LHS: m_0 + 2 m_1 = 6;  RHS: (-5*0 + 4*1 + 1*8)/2 = 6. EXACT!
    //   For f(x) = x^2 on x=0,1,2: y=[0,1,4], m=[0,2,4].
    //   LHS: 0 + 4 = 4; RHS: (0 + 4 + 4)/2 = 4. EXACT!
    //   For f(x) = x on x=0,1,2: y=[0,1,2], m=[1,1,1].
    //   LHS: 3; RHS: (0 + 4 + 2)/2 = 3. EXACT!
    //   For f(x) = 1: y=[1,1,1], m=[0,0,0]. LHS: 0; RHS: (-5+4+1)/2 = 0. EXACT!
    // And symmetric at right (i = n-1):
    //   2 m_{n-2} + m_{n-1} = (1/(2 dx)) * (-y_{n-3} - 4 y_{n-2} + 5 y_{n-1})
    //   Check x^3 on 0,1,2: LHS: 2*3 + 12 = 18; RHS: (-0 - 4 + 40)/2 = 18. EXACT!
    const invDx = 1 / dx;
    const sub = new Float64Array(n);
    const diag = new Float64Array(n);
    const sup = new Float64Array(n);
    const rhs = new Float64Array(n);

    diag[0] = 1;
    sup[0] = 2;
    rhs[0] = 0.5 * invDx * (-5 * y[0] + 4 * y[1] + y[2]);

    for (let i = 1; i < n - 1; i += 1) {
      sub[i] = 1;
      diag[i] = 4;
      sup[i] = 1;
      rhs[i] = 3 * invDx * (y[i + 1] - y[i - 1]);
    }

    sub[n - 1] = 2;
    diag[n - 1] = 1;
    rhs[n - 1] = 0.5 * invDx * (-y[n - 3] - 4 * y[n - 2] + 5 * y[n - 1]);

    // Thomas algorithm
    for (let i = 1; i < n; i += 1) {
      const factor = sub[i] / diag[i - 1];
      diag[i] -= factor * sup[i - 1];
      rhs[i] -= factor * rhs[i - 1];
    }
    const m = new Float64Array(n);
    m[n - 1] = rhs[n - 1] / diag[n - 1];
    for (let i = n - 2; i >= 0; i -= 1) {
      m[i] = (rhs[i] - sup[i] * m[i + 1]) / diag[i];
    }

    const invDx2 = invDx * invDx;
    const invDx3 = invDx2 * invDx;
    for (let i = 0; i < n - 1; i += 1) {
      const dy = y[i + 1] - y[i];
      this.c1[i] = m[i];
      this.c2[i] = 3 * dy * invDx2 - (2 * m[i] + m[i + 1]) * invDx;
      this.c3[i] = -2 * dy * invDx3 + (m[i] + m[i + 1]) * invDx2;
    }
  }

  eval(x) {
    const { x0, dx, n, y, c1, c2, c3 } = this;
    if (n <= 1) return n === 1 ? y[0] : 0;
    let i = Math.floor((x - x0) / dx);
    if (i < 0) i = 0;
    else if (i >= n - 1) i = n - 2;
    const t = x - (x0 + i * dx);
    return y[i] + t * (c1[i] + t * (c2[i] + t * c3[i]));
  }
}

/**
 * Resample a uniform timecourse `origY` sampled on `origX` onto `newX`
 * with reflected padding at both ends, matching rapidtide.resample.doresample.
 */
export function doResample(origX, origY, newX, padLen = 0) {
  const n = origY.length;
  const dx = origX[1] - origX[0];
  const actualPad = Math.min(Math.max(0, padLen || 0), n);

  let yData = origY;
  let x0 = origX[0];
  if (actualPad > 0) {
    const paddedY = new Float64Array(n + 2 * actualPad);
    for (let i = 0; i < actualPad; i += 1) paddedY[i] = origY[actualPad - 1 - i];
    for (let i = 0; i < n; i += 1) paddedY[actualPad + i] = origY[i];
    for (let i = 0; i < actualPad; i += 1) paddedY[actualPad + n + i] = origY[n - 1 - i];
    yData = paddedY;
    x0 = origX[0] - actualPad * dx;
  }

  const spline = new UniformCubicSpline(x0, dx, yData);
  const out = new Float64Array(newX.length);
  const minX = origX[0] - actualPad * dx;
  const maxX = origX[n - 1] + actualPad * dx;
  for (let i = 0; i < newX.length; i += 1) {
    const x = newX[i];
    if (x < minX) out[i] = yData[0];
    else if (x > maxX) out[i] = yData[yData.length - 1];
    else out[i] = spline.eval(x);
  }
  return out;
}

/**
 * Continuous lagged regressor evaluator matching rapidtide.resample.FastResampler.
 */
export class FastResampler {
  constructor(timeaxis, timecourse, { padtime = 60.0 } = {}) {
    this.initStart = timeaxis[0];
    this.initStep = timeaxis[1] - timeaxis[0];
    this.initEnd = timeaxis[timeaxis.length - 1];
    this.padtime = padtime;
    this.firstVal = timecourse[0];
    this.lastVal = timecourse[timecourse.length - 1];
    this.spline = new UniformCubicSpline(this.initStart, this.initStep, timecourse);
  }

  /** Evaluate regressor at array of query times (clamping outside [initStart, initEnd]). */
  yFromX(queryX, out = null) {
    const target = out ?? new Float64Array(queryX.length);
    const { initStart, initEnd, firstVal, lastVal, spline } = this;
    for (let i = 0; i < queryX.length; i += 1) {
      const x = queryX[i];
      if (x <= initStart) target[i] = firstVal;
      else if (x >= initEnd) target[i] = lastVal;
      else target[i] = spline.eval(x);
    }
    return target;
  }

  /** Evaluate regressor shifted by `lagSec`: ev(t) = y(t - lagSec). */
  shiftedAt(baseTimes, lagSec, out = null) {
    const target = out ?? new Float64Array(baseTimes.length);
    const { initStart, initEnd, firstVal, lastVal, spline } = this;
    for (let i = 0; i < baseTimes.length; i += 1) {
      const x = baseTimes[i] - lagSec;
      if (x <= initStart) target[i] = firstVal;
      else if (x >= initEnd) target[i] = lastVal;
      else target[i] = spline.eval(x);
    }
    return target;
  }
}

/**
 * FFT phase-shift time shifting with reflected end padding, matching
 * rapidtide.resample.timeshift(inputtc, shifttrs, padtrs).
 */
export function timeShift(inputTc, shiftTrs, padTrs) {
  const theLen = inputTc.length;
  const actualPad = Math.min(padTrs, theLen);
  const fftLen = theLen + 2 * actualPad;

  const re = new Float64Array(fftLen);
  const im = new Float64Array(fftLen);
  const wRe = new Float64Array(fftLen);
  const wIm = new Float64Array(fftLen);

  // Reflect data at ends
  for (let i = 0; i < actualPad; i += 1) {
    re[i] = inputTc[actualPad - 1 - i];
  }
  for (let i = 0; i < theLen; i += 1) {
    re[actualPad + i] = inputTc[i];
    wRe[actualPad + i] = 1.0;
  }
  for (let i = 0; i < actualPad; i += 1) {
    re[actualPad + theLen + i] = inputTc[theLen - 1 - i];
  }

  fft(re, im, false);
  fft(wRe, wIm, false);

  // Use exact signed DFT bin frequencies so DC (k = 0) stays at zero phase for both even and odd fftLen.
  const half = Math.floor(fftLen / 2);
  const step = (2 * Math.PI) / fftLen;
  for (let k = 0; k < fftLen; k += 1) {
    const signedK = k <= half ? k : k - fftLen;
    let mr;
    let mi;
    if (fftLen % 2 === 0 && k === half) {
      // Real-symmetric Nyquist weight preserves real-valued inverse DFT
      mr = Math.cos(Math.PI * shiftTrs);
      mi = 0;
    } else {
      const arg = signedK * step * shiftTrs;
      mr = Math.cos(arg);
      mi = -Math.sin(arg);
    }

    const dr = re[k];
    const di = im[k];
    re[k] = mr * dr - mi * di;
    im[k] = mr * di + mi * dr;

    const wr = wRe[k];
    const wi = wIm[k];
    wRe[k] = mr * wr - mi * wi;
    wIm[k] = mr * wi + mi * wr;
  }

  fft(re, im, true);
  fft(wRe, wIm, true);

  return {
    shifted: re.subarray(actualPad, actualPad + theLen).slice(),
    weights: wRe.subarray(actualPad, actualPad + theLen).slice(),
    paddedShifted: re,
    paddedWeights: wRe,
    padTrs: actualPad,
  };
}
