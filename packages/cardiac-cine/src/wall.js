export const DEFAULT_RADIAL_RAYS = 360;

/**
 * 4-connected component labeling on a 2D boolean Uint8Array (size nx * ny, x-major: idx = x + y * nx).
 */
function labelConnected4(mask, nx, ny) {
  const n = nx * ny;
  const labels = new Int32Array(n);
  const sizes = [0];
  const queue = new Int32Array(n);
  let nextLabel = 0;

  for (let start = 0; start < n; start++) {
    if (!mask[start] || labels[start] !== 0) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    labels[start] = nextLabel;
    queue[tail++] = start;
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % nx;
      const y = (idx - x) / nx;
      if (x > 0) {
        const nb = idx - 1;
        if (mask[nb] && labels[nb] === 0) {
          labels[nb] = nextLabel;
          queue[tail++] = nb;
        }
      }
      if (x + 1 < nx) {
        const nb = idx + 1;
        if (mask[nb] && labels[nb] === 0) {
          labels[nb] = nextLabel;
          queue[tail++] = nb;
        }
      }
      if (y > 0) {
        const nb = idx - nx;
        if (mask[nb] && labels[nb] === 0) {
          labels[nb] = nextLabel;
          queue[tail++] = nb;
        }
      }
      if (y + 1 < ny) {
        const nb = idx + nx;
        if (mask[nb] && labels[nb] === 0) {
          labels[nb] = nextLabel;
          queue[tail++] = nb;
        }
      }
    }
    sizes.push(tail);
  }
  return { labels, sizes, count: nextLabel };
}

/**
 * Fill enclosed 4-connected holes in a 2D binary mask by flood-filling background from image borders.
 */
export function fillHoles2D(mask, nx, ny) {
  const n = nx * ny;
  const outside = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;

  const enqueue = (idx) => {
    if (!mask[idx] && !outside[idx]) {
      outside[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < nx; x++) {
    enqueue(x);
    enqueue(x + (ny - 1) * nx);
  }
  for (let y = 0; y < ny; y++) {
    enqueue(y * nx);
    enqueue(nx - 1 + y * nx);
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % nx;
    const y = (idx - x) / nx;
    if (x > 0) enqueue(idx - 1);
    if (x + 1 < nx) enqueue(idx + 1);
    if (y > 0) enqueue(idx - nx);
    if (y + 1 < ny) enqueue(idx + nx);
  }

  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    filled[i] = outside[i] ? 0 : 1;
  }
  return filled;
}

/**
 * Topology cleanup for wall-geometry measurement ONLY (raw masks remain untouched for Simpson volumes & mass):
 * 1. Largest 4-connected LV cavity component + enclosed hole filling (detached papillary/trabecular islands).
 * 2. Myocardial 4-connected components 4-adjacent to endoClean (excludes distant stray islands).
 * 3. epiClean = fillHoles2D(endoClean | myoClean).
 */
export function cleanSliceMasks(endo, myo, nx, ny) {
  const n = nx * ny;
  const ccEndo = labelConnected4(endo, nx, ny);
  if (ccEndo.count === 0) {
    return null;
  }
  let bestLabel = 1;
  for (let l = 2; l <= ccEndo.count; l++) {
    if (ccEndo.sizes[l] > ccEndo.sizes[bestLabel]) bestLabel = l;
  }
  const mainEndo = new Uint8Array(n);
  let mainEndoCount = 0;
  for (let i = 0; i < n; i++) {
    if (ccEndo.labels[i] === bestLabel) {
      mainEndo[i] = 1;
      mainEndoCount++;
    }
  }
  const endoClean = fillHoles2D(mainEndo, nx, ny);
  let holesFilled = 0;
  for (let i = 0; i < n; i++) {
    if (endoClean[i] && !mainEndo[i]) holesFilled++;
  }

  const myoOuter = new Uint8Array(n);
  let myoOuterCount = 0;
  for (let i = 0; i < n; i++) {
    if (myo[i] && !endoClean[i]) {
      myoOuter[i] = 1;
      myoOuterCount++;
    }
  }
  if (myoOuterCount === 0) {
    return {
      endoClean,
      myoClean: new Uint8Array(n),
      epiClean: endoClean,
      holesFilled,
      strayMyoRemoved: 0,
      endoVoxelsClean: mainEndoCount + holesFilled,
      myoVoxelsClean: 0,
    };
  }

  const ccMyo = labelConnected4(myoOuter, nx, ny);
  const touching = new Uint8Array(ccMyo.count + 1);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const idx = x + y * nx;
      if (!endoClean[idx]) continue;
      if (x > 0 && ccMyo.labels[idx - 1]) touching[ccMyo.labels[idx - 1]] = 1;
      if (x + 1 < nx && ccMyo.labels[idx + 1]) touching[ccMyo.labels[idx + 1]] = 1;
      if (y > 0 && ccMyo.labels[idx - nx]) touching[ccMyo.labels[idx - nx]] = 1;
      if (y + 1 < ny && ccMyo.labels[idx + nx]) touching[ccMyo.labels[idx + nx]] = 1;
    }
  }

  const myoClean = new Uint8Array(n);
  const unionMask = new Uint8Array(n);
  let myoCleanCount = 0;
  let strayMyoRemoved = 0;
  for (let i = 0; i < n; i++) {
    if (myoOuter[i]) {
      if (touching[ccMyo.labels[i]]) {
        myoClean[i] = 1;
        myoCleanCount++;
      } else {
        strayMyoRemoved++;
      }
    }
    if (endoClean[i] || myoClean[i]) unionMask[i] = 1;
  }
  const epiClean = fillHoles2D(unionMask, nx, ny);
  return {
    endoClean,
    myoClean,
    epiClean,
    holesFilled,
    strayMyoRemoved,
    endoVoxelsClean: mainEndoCount + holesFilled,
    myoVoxelsClean: myoCleanCount,
  };
}

function bilinearSample(arr, nx, ny, x, y) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || ix >= nx - 1 || iy < 0 || iy >= ny - 1) return 0;
  const fx = x - ix;
  const fy = y - iy;
  const row0 = iy * nx;
  const row1 = row0 + nx;
  return (
    arr[row0 + ix] * (1 - fx) * (1 - fy) +
    arr[row0 + ix + 1] * fx * (1 - fy) +
    arr[row1 + ix] * (1 - fx) * fy +
    arr[row1 + ix + 1] * fx * fy
  );
}

/**
 * Physical-space radial chord wall thickness from LV blood-pool centroid.
 * Uses 360 midpoint rays theta_k = (k + 0.5) * 2*pi / 360 in the orthonormal
 * physical slice basis (e1, e2) mapped via invA2x2.
 */
export function measureSliceWall(endo, myo, nx, ny, geom, nRays = DEFAULT_RADIAL_RAYS) {
  const cleaned = cleanSliceMasks(endo, myo, nx, ny);
  if (!cleaned || cleaned.myoVoxelsClean === 0) return null;

  const { endoClean, myoClean, epiClean, holesFilled, strayMyoRemoved } = cleaned;
  let sumX = 0;
  let sumY = 0;
  let countE = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      if (endoClean[x + y * nx]) {
        sumX += x;
        sumY += y;
        countE++;
      }
    }
  }
  if (countE === 0) return null;
  let cx = sumX / countE;
  let cy = sumY / countE;

  // If centroid falls outside a severely crescentic cavity, fall back to interior pixel closest to centroid
  let centroidFallback = false;
  const cxi = Math.round(cx);
  const cyi = Math.round(cy);
  if (cxi < 0 || cxi >= nx || cyi < 0 || cyi >= ny || !endoClean[cxi + cyi * nx]) {
    centroidFallback = true;
    let bestD2 = Infinity;
    let bx = cx;
    let by = cy;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (!endoClean[x + y * nx]) continue;
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 < bestD2) {
          bestD2 = d2;
          bx = x;
          by = y;
        }
      }
    }
    cx = bx;
    cy = by;
  }

  const a00 = geom.a2x2[0][0];
  const a01 = geom.a2x2[0][1];
  const a10 = geom.a2x2[1][0];
  const a11 = geom.a2x2[1][1];
  const inv00 = geom.invA2x2[0][0];
  const inv01 = geom.invA2x2[0][1];
  const inv10 = geom.invA2x2[1][0];
  const inv11 = geom.invA2x2[1][1];

  // Max physical radius from centroid to farthest epiClean pixel + margin
  let maxR2 = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      if (!epiClean[x + y * nx]) continue;
      const dx = x - cx;
      const dy = y - cy;
      const u = a00 * dx + a01 * dy;
      const v = a10 * dx + a11 * dy;
      const r2 = u * u + v * v;
      if (r2 > maxR2) maxR2 = r2;
    }
  }
  const hMin = geom.minInPlaneSpacingMm;
  const rMax = Math.sqrt(maxR2) + 2 * geom.maxInPlaneSpacingMm;
  const dr = 0.25 * hMin;
  const nSteps = Math.max(2, Math.ceil(rMax / dr) + 1);

  const rays = new Float64Array(nRays);
  rays.fill(NaN);
  const validValues = [];

  for (let k = 0; k < nRays; k++) {
    const theta = ((k + 0.5) * 2 * Math.PI) / nRays;
    const cu = Math.cos(theta);
    const sv = Math.sin(theta);
    const dxRay = inv00 * cu + inv01 * sv;
    const dyRay = inv10 * cu + inv11 * sv;

    let lastEndoStep = -1;
    let lastEpiStep = -1;
    for (let s = 0; s < nSteps; s++) {
      const r = s * dr;
      const rx = cx + r * dxRay;
      const ry = cy + r * dyRay;
      if (bilinearSample(endoClean, nx, ny, rx, ry) >= 0.5) lastEndoStep = s;
      if (bilinearSample(epiClean, nx, ny, rx, ry) >= 0.5) lastEpiStep = s;
    }
    if (lastEndoStep < 0 || lastEpiStep < 0) continue;

    let rEndo = lastEndoStep * dr;
    if (lastEndoStep + 1 < nSteps) {
      let lo = lastEndoStep * dr;
      let hi = (lastEndoStep + 1) * dr;
      for (let it = 0; it < 12; it++) {
        const mid = 0.5 * (lo + hi);
        if (bilinearSample(endoClean, nx, ny, cx + mid * dxRay, cy + mid * dyRay) >= 0.5) lo = mid;
        else hi = mid;
      }
      rEndo = 0.5 * (lo + hi);
    }

    let rEpi = lastEpiStep * dr;
    if (lastEpiStep + 1 < nSteps) {
      let lo = lastEpiStep * dr;
      let hi = (lastEpiStep + 1) * dr;
      for (let it = 0; it < 12; it++) {
        const mid = 0.5 * (lo + hi);
        if (bilinearSample(epiClean, nx, ny, cx + mid * dxRay, cy + mid * dyRay) >= 0.5) lo = mid;
        else hi = mid;
      }
      rEpi = 0.5 * (lo + hi);
    }

    if (rEpi - rEndo > 0.25 * hMin) {
      const rMid = 0.5 * (rEndo + rEpi);
      const mx = Math.round(cx + rMid * dxRay);
      const my = Math.round(cy + rMid * dyRay);
      if (mx >= 0 && mx < nx && my >= 0 && my < ny && myoClean[mx + my * nx]) {
        const w = rEpi - rEndo;
        rays[k] = w;
        validValues.push(w);
      }
    }
  }

  if (validValues.length === 0) return null;

  const coveragePct = (100 * validValues.length) / nRays;
  let sumW = 0;
  for (let i = 0; i < validValues.length; i++) sumW += validValues[i];
  const meanThicknessMm = sumW / validValues.length;
  const sorted = [...validValues].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const medianThicknessMm =
    sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
  const ringStatus = coveragePct >= 95 ? "closed" : coveragePct >= 75 ? "partial" : "open";

  return {
    meanThicknessMm,
    medianThicknessMm,
    minThicknessMm: sorted[0],
    maxThicknessMm: sorted[sorted.length - 1],
    coveragePct,
    ringStatus,
    validRayCount: validValues.length,
    rays,
    centroidVoxel: [cx, cy],
    centroidFallback,
    holesFilled,
    strayMyoRemoved,
    myoClean,
    endoClean,
  };
}

/**
 * Paint per-voxel local radial wall thickness (mm) onto every voxel in `myoClean`
 * using circular linear interpolation of the slice's 360-ray angular wall profile.
 */
export function paintWallThicknessSlice(outVol, zOffset, nx, ny, wallResult, geom) {
  if (!wallResult) return;
  const { myoClean, centroidVoxel, rays } = wallResult;
  const nRays = rays.length;
  const [cx, cy] = centroidVoxel;
  const a00 = geom.a2x2[0][0];
  const a01 = geom.a2x2[0][1];
  const a10 = geom.a2x2[1][0];
  const a11 = geom.a2x2[1][1];

  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const idx = x + y * nx;
      if (!myoClean[idx]) continue;
      const dx = x - cx;
      const dy = y - cy;
      const u = a00 * dx + a01 * dy;
      const v = a10 * dx + a11 * dy;
      let theta = Math.atan2(v, u);
      if (theta < 0) theta += 2 * Math.PI;
      const pos = (theta / (2 * Math.PI)) * nRays - 0.5;
      const k0 = ((Math.floor(pos) % nRays) + nRays) % nRays;
      const k1 = (k0 + 1) % nRays;
      const frac = pos - Math.floor(pos);
      const w0 = rays[k0];
      const w1 = rays[k1];
      let val = 0;
      if (Number.isFinite(w0) && Number.isFinite(w1)) {
        val = w0 * (1 - frac) + w1 * frac;
      } else if (Number.isFinite(w0)) {
        val = w0;
      } else if (Number.isFinite(w1)) {
        val = w1;
      }
      outVol[zOffset + idx] = val;
    }
  }
}

/**
 * Topology sanity check: verifies that at ED, myocardium lies primarily OUTSIDE the LV
 * blood pool (larger mean distance from LV centroid than LV blood pool itself).
 * Catches swapped LV/myocardium labels or M&Ms vs ACDC preset mismatches.
 */
export function checkLabelTopology(maskData, nx, ny, nz, edFrame, labels, geom) {
  const nSlice = nx * ny;
  const tOff = edFrame * nSlice * nz;
  let lvR2Sum = 0;
  let lvCount = 0;
  let myoR2Sum = 0;
  let myoCount = 0;
  let touchingPairs = 0;

  const a00 = geom.a2x2[0][0];
  const a01 = geom.a2x2[0][1];
  const a10 = geom.a2x2[1][0];
  const a11 = geom.a2x2[1][1];

  for (let z = 0; z < nz; z++) {
    const zOff = tOff + z * nSlice;
    let sx = 0;
    let sy = 0;
    let c = 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (Math.round(maskData[zOff + x + y * nx]) === labels.lv) {
          sx += x;
          sy += y;
          c++;
        }
      }
    }
    if (c === 0) continue;
    const cx = sx / c;
    const cy = sy / c;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = x + y * nx;
        const v = Math.round(maskData[zOff + idx]);
        if (v !== labels.lv && v !== labels.myo) continue;
        const dx = x - cx;
        const dy = y - cy;
        const u = a00 * dx + a01 * dy;
        const w = a10 * dx + a11 * dy;
        const r2 = u * u + w * w;
        if (v === labels.lv) {
          lvR2Sum += r2;
          lvCount++;
          if (
            labels.myo > 0 &&
            ((x > 0 && Math.round(maskData[zOff + idx - 1]) === labels.myo) ||
              (x + 1 < nx && Math.round(maskData[zOff + idx + 1]) === labels.myo) ||
              (y > 0 && Math.round(maskData[zOff + idx - nx]) === labels.myo) ||
              (y + 1 < ny && Math.round(maskData[zOff + idx + nx]) === labels.myo))
          ) {
            touchingPairs++;
          }
        } else if (labels.myo > 0 && v === labels.myo) {
          myoR2Sum += r2;
          myoCount++;
        }
      }
    }
  }

  if (lvCount === 0 || myoCount === 0) return null;
  const meanLvR = Math.sqrt(lvR2Sum / lvCount);
  const meanMyoR = Math.sqrt(myoR2Sum / myoCount);
  if (touchingPairs === 0) {
    return "LV blood pool and myocardium labels do not touch on any ED slice; verify label convention (e.g., Standard LV vs ACDC vs M&Ms).";
  }
  if (meanMyoR <= meanLvR) {
    return "Myocardium label lies closer to the LV centroid than the LV blood pool at ED; LV and myocardium labels may be swapped.";
  }
  return null;
}
