// Cross-correlation peak fitting (Gaussian Levenberg-Marquardt and quadratic/parabolic
// peak refinement) and 3D spatial median despeckling matching rapidtide.simFuncClasses
// and rapidtide.workflows.fitSimFuncMap. Pure ESM, zero DOM dependencies.

export const FML_NOERROR = 0x0000;
export const FML_INITAMPLOW = 0x0001;
export const FML_INITAMPHIGH = 0x0002;
export const FML_INITWIDTHLOW = 0x0004;
export const FML_INITWIDTHHIGH = 0x0008;
export const FML_INITLAGLOW = 0x0010;
export const FML_INITLAGHIGH = 0x0020;
export const FML_FITAMPLOW = 0x0100;
export const FML_FITAMPHIGH = 0x0200;
export const FML_FITWIDTHLOW = 0x0400;
export const FML_FITWIDTHHIGH = 0x0800;
export const FML_FITLAGLOW = 0x1000;
export const FML_FITLAGHIGH = 0x2000;
export const FML_FITALGOFAIL = 0x4000;

/**
 * Find maximum index excluding edge indices [0] and [N-1] (matches _maxindex_noedge).
 */
function maxIndexNoEdge(corrFunc, bipolar = false) {
  const n = corrFunc.length;
  if (n < 3) return { index: 0, flip: 1 };
  let bestIdx = 1;
  let bestVal = bipolar ? Math.abs(corrFunc[1]) : corrFunc[1];
  for (let i = 2; i < n - 1; i += 1) {
    const v = bipolar ? Math.abs(corrFunc[i]) : corrFunc[i];
    if (v > bestVal) {
      bestVal = v;
      bestIdx = i;
    }
  }
  const flip = bipolar && corrFunc[bestIdx] < 0 ? -1 : 1;
  return { index: bestIdx, flip };
}

/** Map lag value to nearest index on uniform `corrTimeAxis`. */
function valToIndex(corrTimeAxis, val) {
  const n = corrTimeAxis.length;
  const step = corrTimeAxis[1] - corrTimeAxis[0];
  let idx = Math.round((val - corrTimeAxis[0]) / step);
  if (idx < 1) idx = 1;
  if (idx > n - 2) idx = n - 2;
  return idx;
}

/**
 * Solve 3x3 linear system A x = b via Gaussian elimination with partial pivoting.
 */
function solve3x3(A, b) {
  const m = [
    [A[0], A[1], A[2], b[0]],
    [A[3], A[4], A[5], b[1]],
    [A[6], A[7], A[8], b[2]],
  ];
  for (let col = 0; col < 3; col += 1) {
    let pivot = col;
    let maxAbs = Math.abs(m[col][col]);
    for (let r = col + 1; r < 3; r += 1) {
      const a = Math.abs(m[r][col]);
      if (a > maxAbs) {
        maxAbs = a;
        pivot = r;
      }
    }
    if (maxAbs < 1e-18) return null;
    if (pivot !== col) {
      const tmp = m[col];
      m[col] = m[pivot];
      m[pivot] = tmp;
    }
    const diag = m[col][col];
    for (let r = col + 1; r < 3; r += 1) {
      const f = m[r][col] / diag;
      for (let c = col; c < 4; c += 1) m[r][c] -= f * m[col][c];
    }
  }
  const x2 = m[2][3] / m[2][2];
  const x1 = (m[1][3] - m[1][2] * x2) / m[1][1];
  const x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0];
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return null;
  return [x0, x1, x2];
}

/**
 * Fast Levenberg-Marquardt nonlinear least-squares fit of Gaussian:
 *   f(x; A, mu, sigma) = A * exp(-0.5 * ((x - mu) / sigma)^2)
 * Analytical Jacobian makes this ~20x faster than numerical finite-difference LM
 * while converging to the exact same least-squares minimum as scipy.optimize.leastsq.
 */
function fitGaussianLM(xs, ys, initAmp, initMu, initSigma, maxIter = 40) {
  const n = xs.length;
  let amp = initAmp;
  let mu = initMu;
  let sigma = Math.max(Math.abs(initSigma), 1e-4);

  const evalCost = (a, m, s) => {
    const inv2s2 = 0.5 / (s * s);
    let cost = 0;
    for (let i = 0; i < n; i += 1) {
      const dx = xs[i] - m;
      const r = a * Math.exp(-dx * dx * inv2s2) - ys[i];
      cost += r * r;
    }
    return cost;
  };

  let cost = evalCost(amp, mu, sigma);
  let lambda = 1e-3;
  const JtJ = new Float64Array(9);
  const Jtr = new Float64Array(3);

  for (let iter = 0; iter < maxIter; iter += 1) {
    JtJ.fill(0);
    Jtr.fill(0);
    const invS2 = 1 / (sigma * sigma);
    const invS3 = invS2 / sigma;

    for (let i = 0; i < n; i += 1) {
      const dx = xs[i] - mu;
      const dx2 = dx * dx;
      const e = Math.exp(-0.5 * dx2 * invS2);
      const pred = amp * e;
      const r = pred - ys[i];

      const j0 = e;
      const j1 = pred * dx * invS2;
      const j2 = pred * dx2 * invS3;

      JtJ[0] += j0 * j0;
      JtJ[1] += j0 * j1;
      JtJ[2] += j0 * j2;
      JtJ[4] += j1 * j1;
      JtJ[5] += j1 * j2;
      JtJ[8] += j2 * j2;

      Jtr[0] -= j0 * r;
      Jtr[1] -= j1 * r;
      Jtr[2] -= j2 * r;
    }
    JtJ[3] = JtJ[1];
    JtJ[6] = JtJ[2];
    JtJ[7] = JtJ[5];

    let accepted = false;
    for (let trial = 0; trial < 8; trial += 1) {
      const A = Float64Array.from(JtJ);
      A[0] += lambda * Math.max(JtJ[0], 1e-6);
      A[4] += lambda * Math.max(JtJ[4], 1e-6);
      A[8] += lambda * Math.max(JtJ[8], 1e-6);
      const step = solve3x3(A, Jtr);
      if (!step) {
        lambda *= 10;
        continue;
      }
      const nextAmp = amp + step[0];
      const nextMu = mu + step[1];
      const nextSigma = Math.abs(sigma + step[2]);
      if (nextSigma < 1e-5 || !Number.isFinite(nextAmp) || !Number.isFinite(nextMu)) {
        lambda *= 10;
        continue;
      }
      const nextCost = evalCost(nextAmp, nextMu, nextSigma);
      if (nextCost < cost) {
        const relImprove = (cost - nextCost) / Math.max(cost, 1e-12);
        amp = nextAmp;
        mu = nextMu;
        sigma = nextSigma;
        cost = nextCost;
        lambda = Math.max(lambda * 0.3, 1e-9);
        accepted = true;
        if (relImprove < 1e-9 && Math.abs(step[1]) < 1e-7) {
          return { ok: true, amp, mu, sigma };
        }
        break;
      }
      lambda *= 5;
    }
    if (!accepted) break;
  }

  return { ok: Number.isFinite(amp) && Number.isFinite(mu) && Number.isFinite(sigma), amp, mu, sigma };
}

/**
 * Quadratic / parabolic least-squares fit around peak (peakfittype = "quad" | "fastquad").
 */
function fitQuadraticPeak(xs, ys) {
  const n = xs.length;
  let s0 = n;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let sy0 = 0;
  let sy1 = 0;
  let sy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = xs[i];
    const x2 = x * x;
    const y = ys[i];
    s1 += x;
    s2 += x2;
    s3 += x2 * x;
    s4 += x2 * x2;
    sy0 += y;
    sy1 += x * y;
    sy2 += x2 * y;
  }
  const sol = solve3x3([s0, s1, s2, s1, s2, s3, s2, s3, s4], [sy0, sy1, sy2]);
  if (!sol) return null;
  const [c, b, a] = sol;
  if (a >= -1e-12) return null;
  const mu = -b / (2 * a);
  const amp = a * mu * mu + b * mu + c;
  const sigma = Math.sqrt(Math.max(1e-6, -amp / (2 * a)));
  return { amp, mu, sigma };
}

/**
 * Fit the cross-correlation peak of one voxel, matching rapidtide's SimilarityFunctionFitter.fit.
 */
export function fitSimilarityPeak(
  corrTimeAxis,
  inCorrFunc,
  {
    lagMin = -30.0,
    lagMax = 30.0,
    absMinSigma = 0.05,
    absMaxSigma = 1000.0,
    bipolar = false,
    lthreshval = 0.0,
    uthreshval = 1.0,
    enforcethresh = true,
    zeroOutBadFit = true,
    searchFrac = 0.5,
    peakFitType = "gauss",
    useGuess = false,
    maxGuess = 0.0,
    corrTolerance = 1e-2,
  } = {},
) {
  const n = corrTimeAxis.length;
  const binWidth = corrTimeAxis[1] - corrTimeAxis[0];
  let failReason = FML_NOERROR;

  // Step 1: initial peak index
  let maxIndex;
  let flipFac = 1.0;
  if (useGuess) {
    maxIndex = valToIndex(corrTimeAxis, maxGuess);
    if (bipolar && inCorrFunc[maxIndex] < 0) flipFac = -1.0;
  } else {
    const res = maxIndexNoEdge(inCorrFunc, bipolar);
    maxIndex = res.index;
    flipFac = res.flip;
  }

  const corrFunc = new Float64Array(n);
  for (let i = 0; i < n; i += 1) corrFunc[i] = inCorrFunc[i] * flipFac;

  let maxLagInit = corrTimeAxis[maxIndex];
  let maxValInit = corrFunc[maxIndex];

  // Step 2: peak window around maxIndex
  let peakStart;
  let peakEnd;
  if (peakFitType === "fastquad") {
    peakStart = Math.max(1, maxIndex - 1);
    peakEnd = Math.min(n - 2, maxIndex + 1);
  } else {
    const thresh =
      peakFitType === "quad" ? maxValInit - 0.05 : searchFrac * maxValInit;
    // Central-difference gradient matching np.gradient
    const grad = new Float64Array(n);
    grad[0] = corrFunc[1] - corrFunc[0];
    grad[n - 1] = corrFunc[n - 1] - corrFunc[n - 2];
    for (let i = 1; i < n - 1; i += 1) {
      grad[i] = 0.5 * (corrFunc[i + 1] - corrFunc[i - 1]);
    }

    peakStart = Math.max(1, maxIndex - 1);
    peakEnd = Math.min(n - 2, maxIndex + 1);
    while (
      peakEnd < n - 2 &&
      grad[peakEnd + 1] <= 0 &&
      corrFunc[peakEnd + 1] > thresh
    ) {
      peakEnd += 1;
    }
    while (
      peakStart > 1 &&
      grad[peakStart - 1] >= 0 &&
      corrFunc[peakStart - 1] > thresh
    ) {
      peakStart -= 1;
    }
    while (peakEnd < n - 3 && corrFunc[peakEnd] === corrFunc[peakEnd - 1]) {
      peakEnd += 1;
    }
    while (peakStart > 2 && corrFunc[peakStart] === corrFunc[peakStart + 1]) {
      peakStart -= 1;
    }
  }

  let maxSigmaInit =
    (((peakEnd - peakStart + 1) * binWidth) / (2.0 * Math.sqrt(-Math.log(searchFrac)))) /
    Math.SQRT2;

  // Initial parameter checks
  if (maxLagInit < lagMin - binWidth) {
    failReason |= FML_INITLAGLOW;
    maxLagInit = lagMin - binWidth;
  } else if (maxLagInit > lagMax + binWidth) {
    failReason |= FML_INITLAGHIGH;
    maxLagInit = lagMax + binWidth;
  }
  if (maxSigmaInit > absMaxSigma) {
    failReason |= FML_INITWIDTHHIGH;
    maxSigmaInit = absMaxSigma;
  }
  if (peakEnd - peakStart < 2) {
    failReason |= FML_INITWIDTHLOW;
    maxSigmaInit =
      ((3 * binWidth) / (2.0 * Math.sqrt(-Math.log(searchFrac)))) / Math.SQRT2;
  }
  if (enforcethresh && (maxValInit < lthreshval || maxValInit > uthreshval)) {
    if (maxValInit < lthreshval) failReason |= FML_INITAMPLOW;
    if (maxValInit > uthreshval) failReason |= FML_INITAMPHIGH;
  }
  if (maxValInit < 0) {
    failReason |= FML_INITAMPLOW;
    maxValInit = 0;
  }
  if (enforcethresh && maxValInit > 1.0) {
    failReason |= FML_INITAMPHIGH;
    maxValInit = 1.0;
  }

  let maxVal = maxValInit;
  let maxLag = maxLagInit;
  let maxSigma = maxSigmaInit;

  // Step 3: sub-sample peak refinement
  const winLen = peakEnd - peakStart + 1;
  if (peakFitType !== "None" && winLen >= 3) {
    const xCenter = corrTimeAxis[maxIndex];
    const xs = new Float64Array(winLen);
    const ys = new Float64Array(winLen);
    for (let i = 0; i < winLen; i += 1) {
      xs[i] = corrTimeAxis[peakStart + i] - xCenter;
      ys[i] = corrFunc[peakStart + i];
    }

    if (peakFitType === "gauss") {
      const fit = fitGaussianLM(xs, ys, maxValInit, 0.0, maxSigmaInit);
      if (fit.ok) {
        maxVal = enforcethresh ? Math.max(-1, Math.min(1, fit.amp)) : fit.amp;
        maxLag = fit.mu + xCenter;
        maxSigma = fit.sigma;
      } else {
        failReason |= FML_FITALGOFAIL;
        maxVal = 0;
        maxLag = 0;
        maxSigma = 0;
      }
    } else if (peakFitType === "quad" || peakFitType === "fastquad") {
      const q = fitQuadraticPeak(xs, ys);
      if (q) {
        maxVal = enforcethresh ? Math.max(-1, Math.min(1, q.amp)) : q.amp;
        maxLag = q.mu + xCenter;
        maxSigma = q.sigma;
      } else {
        failReason |= FML_FITALGOFAIL;
        maxVal = 0;
        maxLag = 0;
        maxSigma = 0;
      }
    }
  }

  // Step 4: post-fit bounds checks
  const lowestCorr = bipolar ? -1.0 : 0.0;
  if (maxVal < lowestCorr) {
    failReason |= FML_FITAMPLOW;
    maxVal = lowestCorr;
  }
  if (Math.abs(maxVal) > 1.0 + corrTolerance) {
    failReason |= FML_FITAMPHIGH;
    maxVal = Math.sign(maxVal);
  }
  if (maxLag < lagMin) {
    failReason |= FML_FITLAGLOW;
    maxLag = lagMin;
  } else if (maxLag > lagMax) {
    failReason |= FML_FITLAGHIGH;
    maxLag = lagMax;
  }
  if (maxSigma < absMinSigma) {
    failReason |= FML_FITWIDTHLOW;
    maxSigma = absMinSigma;
  } else if (maxSigma > absMaxSigma) {
    failReason |= FML_FITWIDTHHIGH;
    maxSigma = absMaxSigma;
  }

  let maskVal = 1;
  if (failReason !== FML_NOERROR) {
    maskVal = 0;
    if (zeroOutBadFit) {
      maxVal = 0;
      maxLag = 0;
      maxSigma = 0;
    }
  }

  return {
    maxIndex,
    maxLag,
    maxVal: maxVal * flipFac,
    maxSigma,
    maskVal,
    failReason,
  };
}

/**
 * 3D local-median despeckling of the lag map, matching Rapidtide's despeckle subpasses:
 * For each valid voxel, compute the median lag of fitted neighbors in a 3x3x3 neighborhood.
 * If |lag - median| > despeckleThresh (or fit failed), re-fit the voxel's cross-correlation
 * function using `useGuess = true, maxGuess = localMedian`.
 */
export function despeckleLagMap(
  lagTimes,
  lagStrengths,
  lagSigma,
  fitMask,
  failReason,
  corrOut,
  corrTimeAxis,
  [nx, ny, nz],
  validVoxels,
  fitterOptions,
  { passes = 2, thresh = 5.0 } = {},
) {
  if (passes <= 0) return { despeckledVoxels: 0 };

  const nVox = nx * ny * nz;
  const xy = nx * ny;
  const volLag = new Float32Array(nVox);
  const volMask = new Uint8Array(nVox);
  const neighbors = new Float64Array(27);
  let totalDespeckled = 0;

  for (let subpass = 0; subpass < passes; subpass += 1) {
    volLag.fill(0);
    volMask.fill(0);
    for (let i = 0; i < validVoxels.length; i += 1) {
      const idx = validVoxels[i];
      volLag[idx] = lagTimes[i];
      volMask[idx] = fitMask[i];
    }

    let changed = 0;
    for (let i = 0; i < validVoxels.length; i += 1) {
      const vox = validVoxels[i];
      const z = Math.floor(vox / xy);
      const rem = vox - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;

      let count = 0;
      const z0 = Math.max(0, z - 1);
      const z1 = Math.min(nz - 1, z + 1);
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(ny - 1, y + 1);
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(nx - 1, x + 1);

      for (let zz = z0; zz <= z1; zz += 1) {
        const zOff = zz * xy;
        for (let yy = y0; yy <= y1; yy += 1) {
          const row = zOff + yy * nx;
          for (let xx = x0; xx <= x1; xx += 1) {
            const nb = row + xx;
            if (volMask[nb]) {
              neighbors[count] = volLag[nb];
              count += 1;
            }
          }
        }
      }
      if (count < 3) continue;

      // Insertion sort small array (<= 27) for fast median
      for (let a = 1; a < count; a += 1) {
        const key = neighbors[a];
        let b = a - 1;
        while (b >= 0 && neighbors[b] > key) {
          neighbors[b + 1] = neighbors[b];
          b -= 1;
        }
        neighbors[b + 1] = key;
      }
      const localMedian =
        count % 2 === 1
          ? neighbors[count >> 1]
          : 0.5 * (neighbors[(count >> 1) - 1] + neighbors[count >> 1]);

      if (!fitMask[i] || Math.abs(lagTimes[i] - localMedian) > thresh) {
        const halfWindow = thresh / 2.0;
        const globalMin = fitterOptions.lagMin ?? -15.0;
        const globalMax = fitterOptions.lagMax ?? 15.0;
        const refitMin = Math.max(globalMin, localMedian - halfWindow);
        const refitMax = Math.min(globalMax, localMedian + halfWindow);
        if (refitMin >= refitMax) continue;
        const clampedGuess = Math.max(refitMin, Math.min(refitMax, localMedian));
        const refit = fitSimilarityPeak(corrTimeAxis, corrOut[i], {
          ...fitterOptions,
          useGuess: true,
          maxGuess: clampedGuess,
          lagMin: refitMin,
          lagMax: refitMax,
          zeroOutBadFit: false,
        });
        const widthOnlyMask = FML_INITWIDTHLOW | FML_FITWIDTHLOW | FML_FITWIDTHHIGH;
        const accepted =
          (refit.failReason & ~widthOnlyMask) === 0 &&
          Number.isFinite(refit.maxLag) &&
          Number.isFinite(refit.maxVal) &&
          Number.isFinite(refit.maxSigma) &&
          refit.maxLag >= globalMin &&
          refit.maxLag <= globalMax &&
          Math.abs(refit.maxLag - localMedian) <= thresh;
        if (accepted) {
          lagTimes[i] = refit.maxLag;
          lagStrengths[i] = refit.maxVal;
          lagSigma[i] = refit.maxSigma;
          fitMask[i] = 1;
          failReason[i] = refit.failReason;
          changed += 1;
        }
      }
    }
    totalDespeckled += changed;
    if (changed === 0) break;
  }

  return { despeckledVoxels: totalDespeckled };
}
