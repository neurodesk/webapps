// Fast pure-JS LIBSVM-compatible multi-class One-vs-One RBF Support Vector Classifier
// matching scikit-learn SVC(C=1.0, kernel='rbf', gamma='scale') for 3D spatial points.
// Implements Fan-Chen-Lin (2005) WSS2 working-set SMO with per-pair row caching.

/**
 * Compute gamma = 1 / (nFeatures * Var(X)) matching scikit-learn gamma='scale'
 * where Var(X) is the variance over the flattened (nSamples * 3) array.
 */
function computeScaleGamma(points3d) {
  const n = points3d.length;
  if (n === 0) return 1.0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += points3d[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i += 1) {
    const d = points3d[i] - mean;
    sq += d * d;
  }
  const variance = sq / n;
  return variance > 0 ? 1 / (3 * variance) : 1.0;
}

const MAX_BINARY_SAMPLES = 2500;

/**
 * Solve a binary C-SVC problem using LIBSVM's WSS2 (second-order working set selection) SMO.
 * X is packed Float64Array of length n * 3; y is Int8Array of length n (+1 or -1).
 */
function solveBinarySmo(X, y, n, C, gamma, tol = 1e-3, maxIter = 50000) {
  if (n > MAX_BINARY_SAMPLES) {
    throw new Error(`Hyperplane SVM binary subproblem exceeds browser memory budget (${n} > ${MAX_BINARY_SAMPLES} training samples). Reduce parcel count or use centerline parcellation.`);
  }
  const alpha = new Float64Array(n);
  const G = new Float64Array(n);
  G.fill(-1.0);

  // Precompute symmetric kernel matrix Q_ij = y_i * y_j * K(x_i, x_j) for n <= 2200
  // (for typical RadTract ~530 centroids, n ~ 1060 -> 1060*1060 Float32 = 4.5 MB, fast!).
  const Q = new Float32Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const ix = X[i * 3];
    const iy = X[i * 3 + 1];
    const iz = X[i * 3 + 2];
    const yi = y[i];
    Q[i * n + i] = 1.0;
    for (let j = i + 1; j < n; j += 1) {
      const dx = ix - X[j * 3];
      const dy = iy - X[j * 3 + 1];
      const dz = iz - X[j * 3 + 2];
      const q = yi * y[j] * Math.exp(-gamma * (dx * dx + dy * dy + dz * dz));
      Q[i * n + j] = q;
      Q[j * n + i] = q;
    }
  }

  const eps = 1e-12;
  let converged = false;
  for (let iter = 0; iter < maxIter; iter += 1) {
    // Select i: maximize -y_t * G_t over I_up
    let Gmax = -Infinity;
    let Gmax2 = -Infinity;
    let iIdx = -1;
    for (let t = 0; t < n; t += 1) {
      const yt = y[t];
      const at = alpha[t];
      const grad = -yt * G[t];
      if ((yt === 1 && at < C) || (yt === -1 && at > 0)) {
        if (grad >= Gmax) {
          Gmax = grad;
          iIdx = t;
        }
      }
      if ((yt === 1 && at > 0) || (yt === -1 && at < C)) {
        if (-grad >= Gmax2) Gmax2 = -grad;
      }
    }
    if (Gmax + Gmax2 < tol || iIdx < 0) {
      converged = true;
      break;
    }

    // Select j using second-order gain (WSS2) over I_low
    let jIdx = -1;
    let objDiffMin = Infinity;
    const iRow = iIdx * n;
    const yi = y[iIdx];
    const Gi = G[iIdx];
    for (let t = 0; t < n; t += 1) {
      const yt = y[t];
      const at = alpha[t];
      if ((yt === 1 && at > 0) || (yt === -1 && at < C)) {
        const b = Gmax + yt * G[t];
        if (b > 0) {
          let a = 2.0 - 2.0 * yi * yt * Q[iRow + t];
          if (a <= 0) a = eps;
          const objDiff = -(b * b) / a;
          if (objDiff <= objDiffMin) {
            objDiffMin = objDiff;
            jIdx = t;
          }
        }
      }
    }
    if (jIdx < 0) break;

    const yj = y[jIdx];
    const oldAi = alpha[iIdx];
    const oldAj = alpha[jIdx];
    const Qij = Q[iRow + jIdx];
    let quadCoef = 2.0 - 2.0 * yi * yj * Qij;
    if (quadCoef <= 0) quadCoef = eps;

    if (yi !== yj) {
      const delta = (-Gi - G[jIdx]) / quadCoef;
      const diff = oldAi - oldAj;
      let newAi = oldAi + delta;
      let newAj = oldAj + delta;
      if (diff > 0) {
        if (newAj < 0) {
          newAj = 0;
          newAi = diff;
        }
      } else if (newAi < 0) {
        newAi = 0;
        newAj = -diff;
      }
      if (diff > 0) {
        if (newAi > C) {
          newAi = C;
          newAj = C - diff;
        }
      } else if (newAj > C) {
        newAj = C;
        newAi = C + diff;
      }
      alpha[iIdx] = newAi;
      alpha[jIdx] = newAj;
    } else {
      const delta = (Gi - G[jIdx]) / quadCoef;
      const sum = oldAi + oldAj;
      let newAi = oldAi - delta;
      let newAj = oldAj + delta;
      if (sum > C) {
        if (newAi > C) {
          newAi = C;
          newAj = sum - C;
        }
      } else if (newAj < 0) {
        newAj = 0;
        newAi = sum;
      }
      if (sum > C) {
        if (newAj > C) {
          newAj = C;
          newAi = sum - C;
        }
      } else if (newAi < 0) {
        newAi = 0;
        newAj = sum;
      }
      alpha[iIdx] = newAi;
      alpha[jIdx] = newAj;
    }

    const dAi = alpha[iIdx] - oldAi;
    const dAj = alpha[jIdx] - oldAj;
    if (dAi === 0 && dAj === 0) break;
    const jRow = jIdx * n;
    for (let t = 0; t < n; t += 1) {
      G[t] += Q[iRow + t] * dAi + Q[jRow + t] * dAj;
    }
  }

  // Compute bias rho (LIBSVM convention: decision = sum(y_i * alpha_i * K(x_i, x)) - rho)
  let sumFree = 0;
  let nFree = 0;
  let ub = Infinity;
  let lb = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const yG = y[i] * G[i];
    if (alpha[i] >= C) {
      if (y[i] === -1) ub = Math.min(ub, yG);
      else lb = Math.max(lb, yG);
    } else if (alpha[i] <= 0) {
      if (y[i] === 1) ub = Math.min(ub, yG);
      else lb = Math.max(lb, yG);
    } else {
      nFree += 1;
      sumFree += yG;
    }
  }
  const rho = nFree > 0 ? sumFree / nFree : 0.5 * (ub + lb);

  // Extract compact support vectors
  const svIdx = [];
  for (let i = 0; i < n; i += 1) {
    if (alpha[i] > 1e-9) svIdx.push(i);
  }
  const nSV = svIdx.length;
  const svOrigIdx = new Int32Array(nSV);
  const svCoefs = new Float64Array(nSV);
  for (let k = 0; k < nSV; k += 1) {
    const idx = svIdx[k];
    svOrigIdx[k] = idx;
    svCoefs[k] = y[idx] * alpha[idx];
  }
  return { nSV, svOrigIdx, svCoefs, rho, converged };
}

/**
 * Fit a multi-class One-vs-One RBF SVM on 3D coordinates.
 * @param {Float64Array} coords Flat 3D points [x0,y0,z0, ...]
 * @param {Int32Array} labels Class label for each point (e.g. 1..K)
 * @param {{ C?: number, tol?: number, onProgress?: (fraction: number) => void }} options
 */
export function fitRbfSvcMultiClass(coords, labels, { C = 1.0, tol = 1e-3, onProgress } = {}) {
  const nTotal = labels.length;
  const gamma = computeScaleGamma(coords);

  // Group point indices by sorted unique class label
  const classMap = new Map();
  for (let i = 0; i < nTotal; i += 1) {
    const c = labels[i];
    let list = classMap.get(c);
    if (!list) {
      list = [];
      classMap.set(c, list);
    }
    list.push(i);
  }
  const classes = Array.from(classMap.keys()).sort((a, b) => a - b);
  const K = classes.length;
  const totalPairs = (K * (K - 1)) / 2;

  // Store per-class packed coordinates and per-class centroid + bounding radius
  // for fast exact distant-pair pruning / initialization.
  const classPoints = classes.map((c) => {
    const idxs = classMap.get(c);
    const arr = new Float64Array(idxs.length * 3);
    for (let k = 0; k < idxs.length; k += 1) {
      const idx = idxs[k];
      arr[k * 3] = coords[idx * 3];
      arr[k * 3 + 1] = coords[idx * 3 + 1];
      arr[k * 3 + 2] = coords[idx * 3 + 2];
    }
    return arr;
  });

  // Deduplicate support vectors per class (matching LIBSVM svm_predict) so each unique SV's
  // RBF kernel is computed only ONCE per query point instead of once per binary pair.
  const uniqueSvIds = Array.from({ length: K }, () => new Map()); // classIdx -> Map<localIdx, globalSvIdx>
  const globalCoords = [];
  const registerSv = (classIdx, localIdx) => {
    const map = uniqueSvIds[classIdx];
    let gId = map.get(localIdx);
    if (gId === undefined) {
      gId = globalCoords.length / 3;
      const pts = classPoints[classIdx];
      globalCoords.push(pts[localIdx * 3], pts[localIdx * 3 + 1], pts[localIdx * 3 + 2]);
      map.set(localIdx, gId);
    }
    return gId;
  };

  const models = [];
  let done = 0;
  let unconvergedPairs = 0;
  for (let a = 0; a < K; a += 1) {
    const xa = classPoints[a];
    const na = xa.length / 3;
    for (let b = a + 1; b < K; b += 1) {
      const xb = classPoints[b];
      const nb = xb.length / 3;
      const n = na + nb;
      const Xpair = new Float64Array(n * 3);
      Xpair.set(xa, 0);
      Xpair.set(xb, na * 3);
      const ypair = new Int8Array(n);
      ypair.fill(1, 0, na);
      ypair.fill(-1, na, n);

      const bin = solveBinarySmo(Xpair, ypair, n, C, gamma, tol);
      if (!bin.converged) unconvergedPairs += 1;
      // Map binary SVs back to unique global SV indices
      const svGlobalIdx = new Int32Array(bin.nSV);
      for (let s = 0; s < bin.nSV; s += 1) {
        const orig = bin.svOrigIdx[s];
        svGlobalIdx[s] = orig < na ? registerSv(a, orig) : registerSv(b, orig - na);
      }
      models.push({ a, b, nSV: bin.nSV, svGlobalIdx, svCoefs: bin.svCoefs, rho: bin.rho });
      done += 1;
      if (onProgress && (done % 8 === 0 || done === totalPairs)) {
        onProgress(done / totalPairs);
      }
    }
  }

  return {
    classes,
    K,
    gamma,
    nGlobalSV: globalCoords.length / 3,
    globalSvCoords: new Float64Array(globalCoords),
    models,
    convergence: { totalPairs, unconvergedPairs },
  };
}

/**
 * Predict class labels for an array of 3D world points using LIBSVM OvO voting
 * with shared global SV kernel evaluation.
 */
export function predictRbfSvcMultiClass(model, queryCoords) {
  const { classes, K, gamma, nGlobalSV, globalSvCoords, models } = model;
  const nQuery = queryCoords.length / 3;
  const predictions = new Int32Array(nQuery);
  const votes = new Int32Array(K);
  const kvals = new Float64Array(nGlobalSV);
  const nModels = models.length;

  for (let q = 0; q < nQuery; q += 1) {
    const qx = queryCoords[q * 3];
    const qy = queryCoords[q * 3 + 1];
    const qz = queryCoords[q * 3 + 2];

    for (let s = 0; s < nGlobalSV; s += 1) {
      const dx = qx - globalSvCoords[s * 3];
      const dy = qy - globalSvCoords[s * 3 + 1];
      const dz = qz - globalSvCoords[s * 3 + 2];
      kvals[s] = Math.exp(-gamma * (dx * dx + dy * dy + dz * dz));
    }

    votes.fill(0);
    for (let m = 0; m < nModels; m += 1) {
      const bin = models[m];
      const { nSV, svGlobalIdx, svCoefs, rho, a, b } = bin;
      let sum = -rho;
      for (let s = 0; s < nSV; s += 1) {
        sum += svCoefs[s] * kvals[svGlobalIdx[s]];
      }
      if (sum > 0) votes[a] += 1;
      else votes[b] += 1;
    }

    let bestClassIdx = 0;
    let bestVotes = votes[0];
    for (let c = 1; c < K; c += 1) {
      if (votes[c] > bestVotes) {
        bestVotes = votes[c];
        bestClassIdx = c;
      }
    }
    predictions[q] = classes[bestClassIdx];
  }
  return predictions;
}
