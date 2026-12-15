// Cross-sectional cortical bone morphometry (Bouxsein et al. 2010, Table 2):
// Ct.Ar, Tt.Ar, Ma.Ar, Ct.Ar/Tt.Ar, closed 2D Ct.Po, Imax, Imin, J, and pore-filled 3D Ct.Th.
import { computeLocalThicknessMm } from './thickness.js';

export const SLICE_AXES = Object.freeze(['z', 'y', 'x']);
const MIN_MARROW_RATIO = 0.05; // Medullary cavity must be >= 5% of Ct.Ar to distinguish from tiny pores

/**
 * Analyze a single 2D binary slice (nu x nv, physical pixel size du x dv mm):
 * - Selects the largest 8-connected bone component (flagging multi-bone slices, e.g. tibia+fibula).
 * - Uses 4-connected exterior flood-fill from border to find enclosed non-bone components.
 * - Requires largest enclosed hole >= 5% of Ct.Ar to classify as intact medullary cavity (Ma.Ar);
 *   otherwise flags slice as `open_ring` so a breached cortex with a small pore is never misread as marrow.
 * - Smaller enclosed holes inside the cortical wall contribute to closed 2D cortical porosity (Ct.Po).
 * - Computes exact second central area moments (Imax, Imin, J) including rectangular-pixel self-inertia.
 */
function analyzeCorticalSlice(sliceBone, sliceVoi, nu, nv, du, dv, outPoreFill) {
  const M = nu * nv;
  const comp = new Int32Array(M);
  const queue = new Int32Array(M);
  const compSizes = [0];
  let nComps = 0;

  // 1. 2D 8-connected bone components
  for (let i = 0; i < M; i++) {
    if (!sliceBone[i] || comp[i] !== 0) continue;
    nComps++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    comp[i] = nComps;
    while (head < tail) {
      const idx = queue[head++];
      const v = Math.floor(idx / nu);
      const u = idx - v * nu;
      for (let dv0 = -1; dv0 <= 1; dv0++) {
        const vv = v + dv0;
        if (vv < 0 || vv >= nv) continue;
        for (let du0 = -1; du0 <= 1; du0++) {
          if (du0 === 0 && dv0 === 0) continue;
          const uu = u + du0;
          if (uu < 0 || uu >= nu) continue;
          const ni = vv * nu + uu;
          if (sliceBone[ni] && comp[ni] === 0) {
            comp[ni] = nComps;
            queue[tail++] = ni;
          }
        }
      }
    }
    compSizes.push(tail);
  }

  if (nComps === 0) {
    return null;
  }

  let mainComp = 1;
  for (let c = 2; c <= nComps; c++) {
    if (compSizes[c] > compSizes[mainComp]) mainComp = c;
  }
  const primaryBonePixels = compSizes[mainComp];
  // Flag multi-bone if a secondary bone component has >= 5% of the primary component's area
  let multiBone = false;
  for (let c = 1; c <= nComps; c++) {
    if (c !== mainComp && compSizes[c] >= 0.05 * primaryBonePixels) {
      multiBone = true;
      break;
    }
  }

  const primaryMask = new Uint8Array(M);
  let touchesBorder = false;
  for (let i = 0; i < M; i++) {
    if (comp[i] === mainComp) {
      primaryMask[i] = 1;
      const v = Math.floor(i / nu);
      const u = i - v * nu;
      if (u === 0 || u === nu - 1 || v === 0 || v === nv - 1) touchesBorder = true;
      if (sliceVoi) {
        if (
          (u > 0 && !sliceVoi[i - 1]) ||
          (u + 1 < nu && !sliceVoi[i + 1]) ||
          (v > 0 && !sliceVoi[i - nu]) ||
          (v + 1 < nv && !sliceVoi[i + nu])
        ) {
          touchesBorder = true;
        }
      }
    }
  }

  // 2. 4-connected background exterior flood-fill from all 4 image edges and any VOI-excluded pixels
  const bgState = new Int32Array(M); // -1 = exterior/VOI-excluded, >0 = enclosed hole ID
  let head = 0;
  let tail = 0;
  const seedExt = (idx) => {
    if (!primaryMask[idx] && bgState[idx] === 0) {
      bgState[idx] = -1;
      queue[tail++] = idx;
    }
  };
  if (sliceVoi) {
    for (let i = 0; i < M; i++) {
      if (!sliceVoi[i]) seedExt(i);
    }
  }
  for (let u = 0; u < nu; u++) {
    seedExt(u);
    seedExt((nv - 1) * nu + u);
  }
  for (let v = 0; v < nv; v++) {
    seedExt(v * nu);
    seedExt(v * nu + (nu - 1));
  }
  while (head < tail) {
    const idx = queue[head++];
    const v = Math.floor(idx / nu);
    const u = idx - v * nu;
    if (u > 0) seedExt(idx - 1);
    if (u + 1 < nu) seedExt(idx + 1);
    if (v > 0) seedExt(idx - nu);
    if (v + 1 < nv) seedExt(idx + nu);
  }

  // 3. Label all enclosed non-bone holes (4-connected)
  const holeSizes = [0];
  let nHoles = 0;
  for (let i = 0; i < M; i++) {
    if (primaryMask[i] || bgState[i] !== 0) continue;
    nHoles++;
    head = 0;
    tail = 0;
    bgState[i] = nHoles;
    queue[tail++] = i;
    while (head < tail) {
      const idx = queue[head++];
      const v = Math.floor(idx / nu);
      const u = idx - v * nu;
      if (u > 0 && !primaryMask[idx - 1] && bgState[idx - 1] === 0) { bgState[idx - 1] = nHoles; queue[tail++] = idx - 1; }
      if (u + 1 < nu && !primaryMask[idx + 1] && bgState[idx + 1] === 0) { bgState[idx + 1] = nHoles; queue[tail++] = idx + 1; }
      if (v > 0 && !primaryMask[idx - nu] && bgState[idx - nu] === 0) { bgState[idx - nu] = nHoles; queue[tail++] = idx - nu; }
      if (v + 1 < nv && !primaryMask[idx + nu] && bgState[idx + nu] === 0) { bgState[idx + nu] = nHoles; queue[tail++] = idx + nu; }
    }
    holeSizes.push(tail);
  }

  let largestHoleId = 0;
  let largestHolePixels = 0;
  let totalHolePixels = 0;
  for (let h = 1; h <= nHoles; h++) {
    totalHolePixels += holeSizes[h];
    if (holeSizes[h] > largestHolePixels) {
      largestHolePixels = holeSizes[h];
      largestHoleId = h;
    }
  }

  const pixelAreaMm2 = du * dv;
  const ctArMm2 = primaryBonePixels * pixelAreaMm2;
  const intactRing = largestHolePixels >= MIN_MARROW_RATIO * primaryBonePixels;
  const ringStatus = !intactRing
    ? touchesBorder
      ? 'open_or_cropped'
      : 'open_ring'
    : multiBone
    ? 'intact_multi_bone'
    : touchesBorder
    ? 'intact_border_tangent'
    : 'intact';

  let ttArMm2 = null;
  let maArMm2 = null;
  let ctArOverTtArPct = null;
  let closedPorePixels = 0;
  let closedCtPoPct = null;

  if (intactRing) {
    closedPorePixels = totalHolePixels - largestHolePixels;
    maArMm2 = largestHolePixels * pixelAreaMm2;
    ttArMm2 = (primaryBonePixels + totalHolePixels) * pixelAreaMm2;
    ctArOverTtArPct = (100 * ctArMm2) / ttArMm2;
    closedCtPoPct = (100 * closedPorePixels) / (primaryBonePixels + closedPorePixels);
  }

  // Fill closed intracortical pores (NOT medullary cavity, and never VOI-excluded pixels) for unbiased 3D Ct.Th.
  // On open-ring slices, any remaining enclosed hole is smaller than MIN_MARROW_RATIO * Ct.Ar (i.e. a closed pore).
  for (let i = 0; i < M; i++) {
    if (sliceVoi && !sliceVoi[i]) continue;
    const isClosedPore = bgState[i] > 0 && (!intactRing || bgState[i] !== largestHoleId);
    if (primaryMask[i] || isClosedPore) {
      outPoreFill[i] = 1;
    }
  }

  // 4. Exact 2D area moments of inertia of primary cortical bone about its centroid
  let sumU = 0;
  let sumV = 0;
  for (let i = 0; i < M; i++) {
    if (!primaryMask[i]) continue;
    const v = Math.floor(i / nu);
    const u = i - v * nu;
    sumU += (u + 0.5) * du;
    sumV += (v + 0.5) * dv;
  }
  const cu = sumU / primaryBonePixels;
  const cv = sumV / primaryBonePixels;

  // Individual rectangular pixel self-moments: I_uu_self = (du*dv)*dv^2/12 (about u-axis = y^2 dA),
  // I_vv_self = (du*dv)*du^2/12 (about v-axis = x^2 dA)
  const selfIuu = (pixelAreaMm2 * dv * dv) / 12;
  const selfIvv = (pixelAreaMm2 * du * du) / 12;
  let iuu = 0; // integral (v - cv)^2 dA
  let ivv = 0; // integral (u - cu)^2 dA
  let iuv = 0; // integral (u - cu)(v - cv) dA

  for (let i = 0; i < M; i++) {
    if (!primaryMask[i]) continue;
    const v = Math.floor(i / nu);
    const u = i - v * nu;
    const dxMm = (u + 0.5) * du - cu;
    const dyMm = (v + 0.5) * dv - cv;
    iuu += pixelAreaMm2 * dyMm * dyMm + selfIuu;
    ivv += pixelAreaMm2 * dxMm * dxMm + selfIvv;
    iuv += pixelAreaMm2 * dxMm * dyMm;
  }

  const trace = iuu + ivv;
  const diff = iuu - ivv;
  const disc = Math.hypot(diff, 2 * iuv);
  const imaxMm4 = 0.5 * (trace + disc);
  const iminMm4 = Math.max(0, 0.5 * (trace - disc));
  const jMm4 = imaxMm4 + iminMm4;

  return {
    primaryBonePixels,
    multiBone,
    touchesBorder,
    intactRing,
    ringStatus,
    ctArMm2,
    ttArMm2,
    maArMm2,
    ctArOverTtArPct,
    closedCtPoPct,
    imaxMm4,
    iminMm4,
    jMm4,
  };
}

/**
 * Run 3D + slice-wise cross-sectional cortical bone morphometry along `sliceAxis` ('z' | 'y' | 'x').
 */
export function analyzeCortical({ seg, dims, spacingMm, voiMask = null, sliceAxis = 'z', maxPaintVisits }) {
  if (!SLICE_AXES.includes(sliceAxis)) {
    throw new Error(`Unsupported sliceAxis "${sliceAxis}". Choose: ${SLICE_AXES.join(', ')}.`);
  }
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const xy = nx * ny;
  const { dx, dy, dz } = spacingMm;

  let nSlices;
  let nu;
  let nv;
  let du;
  let dv;
  let getIdx;
  if (sliceAxis === 'z') {
    nSlices = nz; nu = nx; nv = ny; du = dx; dv = dy;
    getIdx = (s, u, v) => s * xy + v * nx + u;
  } else if (sliceAxis === 'y') {
    nSlices = ny; nu = nx; nv = nz; du = dx; dv = dz;
    getIdx = (s, u, v) => v * xy + s * nx + u;
  } else {
    nSlices = nx; nu = ny; nv = nz; du = dy; dv = dz;
    getIdx = (s, u, v) => v * xy + u * nx + s;
  }

  const poreFilled3d = new Uint8Array(N);
  const sliceBone = new Uint8Array(nu * nv);
  const sliceVoi = voiMask ? new Uint8Array(nu * nv) : null;
  const sliceFill = new Uint8Array(nu * nv);
  const sliceRecords = [];

  for (let s = 0; s < nSlices; s++) {
    sliceBone.fill(0);
    if (sliceVoi) sliceVoi.fill(0);
    sliceFill.fill(0);
    let any = false;
    for (let v = 0; v < nv; v++) {
      for (let u = 0; u < nu; u++) {
        const idx = getIdx(s, u, v);
        const inVoi = !voiMask || Boolean(voiMask[idx]);
        if (sliceVoi && inVoi) sliceVoi[v * nu + u] = 1;
        if (seg[idx] && inVoi) {
          sliceBone[v * nu + u] = 1;
          any = true;
        }
      }
    }
    if (!any) continue;
    const rec = analyzeCorticalSlice(sliceBone, sliceVoi, nu, nv, du, dv, sliceFill);
    if (!rec) continue;
    sliceRecords.push({ slice: s, ...rec });
    for (let v = 0; v < nv; v++) {
      for (let u = 0; u < nu; u++) {
        if (sliceFill[v * nu + u]) {
          poreFilled3d[getIdx(s, u, v)] = 1;
        }
      }
    }
  }

  if (!sliceRecords.length) {
    throw new Error('No cortical bone slices found inside the VOI.');
  }

  // 3D local cortical thickness on the closed-pore-filled cortical shell (unbiased by intracortical pores)
  const ctTh = computeLocalThicknessMm(poreFilled3d, dims, spacingMm, {
    maxPaintVisits,
    phaseLabel: 'cortical thickness',
  });

  const intactSlices = sliceRecords.filter((r) => r.intactRing);
  const openSlices = sliceRecords.length - intactSlices.length;
  const multiBoneSlices = sliceRecords.filter((r) => r.multiBone).length;

  const meanOf = (arr, fn) => (arr.length ? arr.reduce((a, r) => a + fn(r), 0) / arr.length : null);
  const warnings = [];
  if (openSlices > 0) {
    warnings.push(
      `${openSlices}/${sliceRecords.length} bone slices had an open or cropped cortical ring and were excluded from Tt.Ar, Ma.Ar, and closed Ct.Po averages.`,
    );
  }
  if (multiBoneSlices > 0) {
    warnings.push(
      `${multiBoneSlices} slices contained multiple bone cross-sections; only the largest cortical component per slice was measured.`,
    );
  }

  return {
    sliceAxis,
    sliceRecords,
    totalBoneSlices: sliceRecords.length,
    intactRingSlices: intactSlices.length,
    openRingSlices: openSlices,
    multiBoneSlices,
    ctThMapMm: ctTh.mapMm,
    ctThDefined: ctTh.defined,
    ctThDiagnostics: {
      survivingCenters: ctTh.survivingCenters,
      estimatedVisits: ctTh.estimatedVisits,
      maxRadiusMm: ctTh.maxRadiusMm,
    },
    poreFilledMask: poreFilled3d,
    summary: {
      ctArMeanMm2: meanOf(sliceRecords, (r) => r.ctArMm2),
      ttArMeanMm2: meanOf(intactSlices, (r) => r.ttArMm2),
      maArMeanMm2: meanOf(intactSlices, (r) => r.maArMm2),
      ctArOverTtArMeanPct: meanOf(intactSlices, (r) => r.ctArOverTtArPct),
      closedCtPoMeanPct: meanOf(intactSlices, (r) => r.closedCtPoPct),
      imaxMeanMm4: meanOf(sliceRecords, (r) => r.imaxMm4),
      iminMeanMm4: meanOf(sliceRecords, (r) => r.iminMm4),
      jMeanMm4: meanOf(sliceRecords, (r) => r.jMm4),
    },
    warnings,
  };
}
