import assert from 'node:assert/strict';
import test from 'node:test';
import {
  solveLinearSystem,
  invertMatrix,
  factorizeQr,
  solveWithQr,
  solveQrLeastSquares,
  solveCholesky,
  gaussLegendre,
  eigenSym3x3,
  eigenSymNxN,
  jacobiSvd,
  svdSquare,
  solveSvd,
  solveBoundedLM,
  nnlsSolve,
  NNLSGramWorkspace,
  solveNnls2Gram,
  bracketRootMonotonic,
  brentRoot,
  brentMinimize,
  goldenSectionMinimize,
  fft1d,
  fftn,
  fft,
  fftRadix2,
  computeHilbertEnvelope,
  designButterworthSos,
  designNotchSection,
  sosFiltFilt,
  biquadFiltfilt,
  designIirNotch,
  roundHalfEven,
  quantile,
  median,
  summarizeValues,
  buildHistogram,
} from '../src/index.js';

test('linear algebra: Gaussian elimination, inversion, Householder QR, Cholesky, and Gauss-Legendre', () => {
  const A = new Float64Array([
    4, 1, -1,
    1, 3, 2,
    -1, 2, 5,
  ]);
  const b = new Float64Array([5, 13, 18]);
  const x = solveLinearSystem(A, b, 3);
  assert.ok(x);
  for (let i = 0; i < 3; i += 1) {
    const ax = A[i * 3] * x[0] + A[i * 3 + 1] * x[1] + A[i * 3 + 2] * x[2];
    assert.ok(Math.abs(ax - b[i]) < 1e-12);
  }

  const xChol = solveCholesky(A, b, 3);
  assert.ok(xChol);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(xChol[i] - x[i]) < 1e-12);
  }

  const inv = invertMatrix([
    [4, 1, -1],
    [1, 3, 2],
    [-1, 2, 5],
  ]);
  assert.ok(inv);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      let sum = 0;
      for (let k = 0; k < 3; k += 1) sum += A[i * 3 + k] * inv[k][j];
      assert.ok(Math.abs(sum - (i === j ? 1 : 0)) < 1e-12);
    }
  }

  // Overdetermined least-squares fit of y = 2 + 3*t
  const t = [0, 1, 2, 3, 4];
  const m = t.length;
  const design = new Float64Array(m * 2);
  const y = new Float64Array(m);
  for (let i = 0; i < m; i += 1) {
    design[i * 2] = 1;
    design[i * 2 + 1] = t[i];
    y[i] = 2 + 3 * t[i];
  }
  const qr = factorizeQr(design, m, 2);
  assert.equal(qr.ok, true);
  const beta = solveWithQr(qr, y);
  const direct = solveQrLeastSquares(design, y, m, 2);
  assert.equal(direct.ok, true);
  assert.ok(Math.abs(beta[0] - 2) < 1e-12 && Math.abs(beta[1] - 3) < 1e-12);
  assert.ok(Math.abs(direct.x[0] - beta[0]) < 1e-14 && Math.abs(direct.x[1] - beta[1]) < 1e-14);

  // Gauss-Legendre integrates x^6 on [-1, 1] exactly with n = 4 (exact up to degree 7)
  const { nodes, weights } = gaussLegendre(4);
  let integral = 0;
  for (let i = 0; i < 4; i += 1) integral += weights[i] * nodes[i] ** 6;
  assert.ok(Math.abs(integral - 2 / 7) < 1e-14);
});

test('symmetric 3x3 and NxN eigensolvers plus Jacobi SVD', () => {
  const sym = [
    [5, 2, 1],
    [2, 6, 3],
    [1, 3, 7],
  ];
  const eig = eigenSym3x3(sym);
  const eig6 = eigenSym3x3(5, 6, 7, 2, 1, 3);
  assert.ok(eig.values[0] >= eig.values[1] && eig.values[1] >= eig.values[2]);
  for (let k = 0; k < 3; k += 1) {
    assert.ok(Math.abs(eig.values[k] - eig6.values[k]) < 1e-14);
    const v = eig.vectors[k];
    for (let r = 0; r < 3; r += 1) {
      const av = sym[r][0] * v[0] + sym[r][1] * v[1] + sym[r][2] * v[2];
      assert.ok(Math.abs(av - eig.values[k] * v[r]) < 1e-12);
    }
  }

  const eig4 = eigenSymNxN([
    [4, 1, 0, 0],
    [1, 3, 1, 0],
    [0, 1, 2, 1],
    [0, 0, 1, 5],
  ]);
  assert.ok(eig4.values[0] >= eig4.values[1] && eig4.values[1] >= eig4.values[2] && eig4.values[2] >= eig4.values[3]);
  const trace = eig4.values.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(trace - 14) < 1e-12);

  // Thin 4x3 SVD reconstruction A = U * diag(S) * V^T
  const aRect = new Float64Array([
    1, 2, 3,
    4, 5, 6,
    7, 8, 10,
    2, -1, 4,
  ]);
  const { U, S, V, converged } = jacobiSvd(aRect, 4, 3);
  assert.equal(converged, true);
  assert.ok(S[0] >= S[1] && S[1] >= S[2] && S[2] > 0);
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      let recon = 0;
      for (let k = 0; k < 3; k += 1) recon += U[k * 4 + i] * S[k] * V[k * 3 + j];
      assert.ok(Math.abs(recon - aRect[i * 3 + j]) < 1e-11);
    }
  }

  const sq = new Float64Array([3, 1, 0, 2, 4, 1, -1, 2, 5]);
  const rhs = new Float64Array([5, 13, 16]);
  const { solution: xSvd, conditionNumber } = solveSvd(sq, rhs, 3);
  assert.ok(conditionNumber > 1 && conditionNumber < 10);
  const sqFact = svdSquare(sq, 3);
  assert.ok(sqFact.S[0] >= sqFact.S[2]);
  for (let i = 0; i < 3; i += 1) {
    const ax = sq[i * 3] * xSvd[0] + sq[i * 3 + 1] * xSvd[1] + sq[i * 3 + 2] * xSvd[2];
    assert.ok(Math.abs(ax - rhs[i]) < 1e-11);
  }
});

test('bounded LM, Lawson-Hanson NNLS, 2-variable NNLS, and 1D Brent/golden-section optimizers', () => {
  // Exponential decay fit y(t) = A * exp(-R * t)
  const times = [0, 10, 20, 40, 80, 120];
  const truth = [250, 0.025];
  const obs = times.map((t) => truth[0] * Math.exp(-truth[1] * t));
  const fit = solveBoundedLM(
    (p, rOut, JOut) => {
      for (let i = 0; i < times.length; i += 1) {
        const e = Math.exp(-p[1] * times[i]);
        rOut[i] = p[0] * e - obs[i];
        JOut[i * 2] = e;
        JOut[i * 2 + 1] = -p[0] * times[i] * e;
      }
    },
    times.length,
    [180, 0.01],
    [0, 0],
    [1000, 1],
  );
  assert.equal(fit.converged, true);
  assert.ok(Math.abs(fit.params[0] - truth[0]) < 1e-8);
  assert.ok(Math.abs(fit.params[1] - truth[1]) < 1e-10);

  // NNLS with one inactive (zero) component (column-major 4 x 3 design matrix)
  const A = new Float64Array([
    1, 0, 1, 2,
    0, 1, 1, 0,
    1, 1, 0, 1,
  ]);
  const b = new Float64Array([3, -0.5, 1.5, 5]);
  const res = nnlsSolve(A, 4, 3, b, 0);
  const ws = new NNLSGramWorkspace(4, 3).load(A, b);
  const wsResSq = ws.solve(A, b, 0);
  const wsX = ws.copySolutionInto(new Float64Array(3));
  for (let j = 0; j < 3; j += 1) {
    assert.ok(res.x[j] >= 0);
    assert.ok(Math.abs(res.x[j] - wsX[j]) < 1e-10);
  }
  assert.ok(Math.abs(res.resNormSq - wsResSq) < 1e-10);

  // 2-variable Gram NNLS
  const g2 = solveNnls2Gram(4, 1, 5, 10, -2, 30, 10);
  assert.ok(g2.a > 0 && g2.b === 0);

  // Brent root + minimize + golden-section minimize
  const bracket = bracketRootMonotonic((x) => x * x - 2, 0.5, 0.5);
  assert.ok(bracket.fa * bracket.fb <= 0);
  const root = brentRoot((x) => x * x - 2, bracket.a, bracket.b, bracket.fa, bracket.fb, { xatol: 1e-12 });
  assert.ok(Math.abs(root.x - Math.SQRT2) < 1e-11);

  const minB = brentMinimize((x) => (x - 1.37) ** 2 + 2, -2, 5, { xatol: 1e-10, xrtol: 1e-10 });
  const minG = goldenSectionMinimize((x) => (x - 1.37) ** 2 + 2, -2, 5, { tol: 1e-10 });
  assert.ok(Math.abs(minB.x - 1.37) < 1e-7 && Math.abs(minB.y - 2) < 1e-12);
  assert.ok(Math.abs(minG.x - 1.37) < 1e-6 && Math.abs(minG.y - 2) < 1e-12);
});

test('FFT (unscaled/scaled/nD + Hilbert envelope), Butterworth zero-phase IIR filtering, and stats', () => {
  // Non-power-of-two Bluestein round-trip via unscaled fft1d and scaled fft
  const n = 15;
  const orig = Float64Array.from({ length: n }, (_, k) => Math.sin(2 * Math.PI * 2 * k / n) + 0.5 * Math.cos(2 * Math.PI * 4 * k / n));
  const re1 = Float64Array.from(orig);
  const im1 = new Float64Array(n);
  fft1d(re1, im1, false);
  fft1d(re1, im1, true);
  for (let i = 0; i < n; i += 1) {
    assert.ok(Math.abs(re1[i] / n - orig[i]) < 1e-11);
  }

  const re2 = Float64Array.from(orig);
  const im2 = new Float64Array(n);
  fft(re2, im2, false);
  fft(re2, im2, true);
  for (let i = 0; i < n; i += 1) {
    assert.ok(Math.abs(re2[i] - orig[i]) < 1e-11);
  }

  // Radix-2 power-of-two roundtrip
  const reR2 = Float64Array.from({ length: 16 }, (_, k) => Math.cos(2 * Math.PI * 3 * k / 16));
  const imR2 = new Float64Array(16);
  fftRadix2(reR2, imR2, false);
  fftRadix2(reR2, imR2, true);
  assert.ok(Math.abs(reR2[0] - 1) < 1e-12);

  // 2D FFT roundtrip
  const re2d = Float64Array.from([1, 2, 3, 4, 5, 6]);
  const im2d = new Float64Array(6);
  fftn(re2d, im2d, [3, 2], false);
  fftn(re2d, im2d, [3, 2], true);
  for (let i = 0; i < 6; i += 1) assert.ok(Math.abs(re2d[i] / 6 - (i + 1)) < 1e-11);

  // Hilbert envelope of a pure cosine should be ~1.0 in interior
  const cosSig = Float64Array.from({ length: 128 }, (_, k) => Math.cos(2 * Math.PI * 8 * k / 128));
  const env = computeHilbertEnvelope(cosSig);
  for (let k = 16; k < 112; k += 1) assert.ok(Math.abs(env[k] - 1) < 1e-10);

  // Odd-length Hilbert envelope regression (n = 1, 5, 101): verify all negative-frequency bins
  // starting at (n + 1) / 2 are zeroed, matching the direct DFT analytic-signal definition.
  function directHilbertEnvelope(sig) {
    const N = sig.length;
    const Xre = new Float64Array(N);
    const Xim = new Float64Array(N);
    for (let k = 0; k < N; k += 1) {
      for (let m = 0; m < N; m += 1) {
        const angle = (-2 * Math.PI * k * m) / N;
        Xre[k] += sig[m] * Math.cos(angle);
        Xim[k] += sig[m] * Math.sin(angle);
      }
    }
    const h = new Float64Array(N);
    if (N > 0) h[0] = 1;
    if (N % 2 === 0 && N > 0) {
      h[N / 2] = 1;
      for (let k = 1; k < N / 2; k += 1) h[k] = 2;
    } else {
      for (let k = 1; k < (N + 1) / 2; k += 1) h[k] = 2;
    }
    const out = new Float64Array(N);
    for (let m = 0; m < N; m += 1) {
      let re = 0;
      let im = 0;
      for (let k = 0; k < N; k += 1) {
        const angle = (2 * Math.PI * k * m) / N;
        const hr = Xre[k] * h[k];
        const hi = Xim[k] * h[k];
        re += hr * Math.cos(angle) - hi * Math.sin(angle);
        im += hr * Math.sin(angle) + hi * Math.cos(angle);
      }
      out[m] = Math.hypot(re / N, im / N);
    }
    return out;
  }

  // n = 1
  const env1 = computeHilbertEnvelope(Float64Array.from([-3.5]));
  assert.equal(env1.length, 1);
  assert.ok(Math.abs(env1[0] - 3.5) < 1e-12);

  // n = 5 and n = 101: general odd-length signals vs direct DFT analytic signal
  for (const oddN of [5, 101]) {
    const oddSig = Float64Array.from({ length: oddN }, (_, m) =>
      0.3 + Math.cos((2 * Math.PI * ((oddN - 1) / 2) * m) / oddN) + 0.4 * Math.sin((2 * Math.PI * 1 * m) / oddN));
    const got = computeHilbertEnvelope(oddSig);
    const expected = directHilbertEnvelope(oddSig);
    for (let m = 0; m < oddN; m += 1) {
      assert.ok(Math.abs(got[m] - expected[m]) < 1e-11, `n=${oddN} m=${m}: ${got[m]} vs ${expected[m]}`);
    }

    // Pure cosine at highest positive frequency (n - 1) / 2 must have unit envelope everywhere
    const pureCos = Float64Array.from({ length: oddN }, (_, m) =>
      Math.cos((2 * Math.PI * ((oddN - 1) / 2) * m) / oddN));
    const pureEnv = computeHilbertEnvelope(pureCos);
    for (let m = 0; m < oddN; m += 1) {
      assert.ok(Math.abs(pureEnv[m] - 1) < 1e-11, `pure cosine n=${oddN} m=${m}: ${pureEnv[m]}`);
    }
  }

  // Zero-phase Butterworth bandpass keeps 10 Hz, attenuates 80 Hz at fs = 256 Hz
  const fs = 256;
  const sig = Float64Array.from({ length: 1024 }, (_, k) =>
    Math.sin(2 * Math.PI * 10 * k / fs) + Math.sin(2 * Math.PI * 80 * k / fs));
  const sos = designButterworthSos({ order: 4, highpassHz: 2, lowpassHz: 30, fs });
  const filtered = sosFiltFilt(sos, sig);
  let err10 = 0;
  for (let k = 256; k < 768; k += 1) {
    err10 = Math.max(err10, Math.abs(filtered[k] - Math.sin(2 * Math.PI * 10 * k / fs)));
  }
  assert.ok(err10 < 0.02);

  // 50 Hz notch suppresses 50 Hz tone
  const notchSos = [designNotchSection(50, 30, fs)];
  const hum = Float64Array.from({ length: 512 }, (_, k) => Math.sin(2 * Math.PI * 50 * k / fs));
  const notched = sosFiltFilt(notchSos, hum);
  const { b, a } = designIirNotch(50, 30, fs);
  const notchedBq = biquadFiltfilt(b, a, hum);
  let peak = 0;
  let diff = 0;
  for (let k = 150; k < 360; k += 1) {
    peak = Math.max(peak, Math.abs(notched[k]));
    diff = Math.max(diff, Math.abs(notched[k] - notchedBq[k]));
  }
  assert.ok(peak < 0.02);
  assert.ok(diff < 1e-11);

  // Stats & NumPy round-half-to-even
  assert.equal(roundHalfEven(2.5), 2);
  assert.equal(roundHalfEven(3.5), 4);
  assert.equal(median([10, 2, 8, 4, Number.NaN]), 6);
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
  const summary = summarizeValues([1, 2, 3, 4, 5]);
  assert.equal(summary.count, 5);
  assert.equal(summary.median, 3);
  assert.equal(summary.iqr, 2);
  const hist = buildHistogram([1, 2, 3, 4, 5], 4, { upperQuantile: 1, decimals: 1 });
  assert.equal(hist.counts.reduce((acc, c) => acc + c, 0), 5);
});
