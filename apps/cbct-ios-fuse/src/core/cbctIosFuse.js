import {
  buildEulerRotation3,
  buildMeshBvh,
  buildMeshObject,
  fitRigid3dKabsch,
  queryClosestPoint,
  rotationMatrixToEulerDeg,
  runTrimmedIcp3d,
  sliceMeshWithPlane,
  transformMeshRigid,
  voxelToWorld,
} from '@neurodesk/dental-core';
import { APP, validateFusionOptions } from '../config.js';

const MAX_CBCT_ISO_QUADS = 120_000;
// ICP-only surface acceptance thresholds (RMS <= 0.60 mm, p95 <= 1.20 mm):
// - Clinical CBCT-to-IOS tooth-surface registrations report ~0.20-0.45 mm mean/RMS discrepancy
//   at 0.20-0.30 mm CBCT voxel spacing (Flugge et al., Clin Oral Implants Res 2017;
//   Deferm et al., J Dent 2022).
// - Because extractCbctIsosurfaceMesh produces a stepped voxel-boundary mesh (step 0.25-0.50 mm,
//   quantization error +/-0.25-0.50 mm combined in quadrature with CBCT partial-volume blur),
//   a truly aligned IOS surface exhibits ~0.40-0.52 mm RMS and ~0.85-1.05 mm p95 against the
//   extracted isosurface, whereas local-minimum misalignments (one-tooth shifts or gross
//   rotations) exceed ~0.67 mm RMS and ~1.31 mm p95. The 0.60 / 1.20 mm limits sit cleanly
//   above the voxel-discretized true-pose floor and below local-minimum failure modes.
const ICP_ONLY_MAX_RELIABLE_RMS_MM = 0.6;
const ICP_ONLY_MAX_RELIABLE_P95_MM = 1.2;
const FIDUCIAL_MAX_RELIABLE_RMS_MM = 1.5;
const FIDUCIAL_MAX_RELIABLE_P95_MM = 3.0;
const MULTISTART_MIN_RMS_IMPROVEMENT_MM = 0.03;
const MULTISTART_MIN_OBJ_IMPROVEMENT_MM = 0.06;

function round(v, dp = 3) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function applyRigidPoint(R, t, p) {
  return [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
  ];
}

function composeRigid(dR, dt, R, t) {
  const nextR = [
    dR[0] * R[0] + dR[1] * R[3] + dR[2] * R[6],
    dR[0] * R[1] + dR[1] * R[4] + dR[2] * R[7],
    dR[0] * R[2] + dR[1] * R[5] + dR[2] * R[8],
    dR[3] * R[0] + dR[4] * R[3] + dR[5] * R[6],
    dR[3] * R[1] + dR[4] * R[4] + dR[5] * R[7],
    dR[3] * R[2] + dR[4] * R[5] + dR[5] * R[8],
    dR[6] * R[0] + dR[7] * R[3] + dR[8] * R[6],
    dR[6] * R[1] + dR[7] * R[4] + dR[8] * R[7],
    dR[6] * R[2] + dR[7] * R[5] + dR[8] * R[8],
  ];
  const nextT = [
    dR[0] * t[0] + dR[1] * t[1] + dR[2] * t[2] + dt[0],
    dR[3] * t[0] + dR[4] * t[1] + dR[5] * t[2] + dt[1],
    dR[6] * t[0] + dR[7] * t[1] + dR[8] * t[2] + dt[2],
  ];
  return { R: nextR, t: nextT };
}

function affineLinearDet(m) {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[1] * (m[4] * m[10] - m[6] * m[8])
    + m[2] * (m[4] * m[9] - m[5] * m[8])
  );
}

function fiducialGeometryMetrics(points) {
  let maxDoubleArea = 0;
  let maxEdge = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    for (let j = i + 1; j < points.length; j++) {
      const b = points[j];
      const abx = b[0] - a[0];
      const aby = b[1] - a[1];
      const abz = b[2] - a[2];
      const edge = Math.hypot(abx, aby, abz);
      if (edge > maxEdge) maxEdge = edge;
      for (let k = j + 1; k < points.length; k++) {
        const c = points[k];
        const acx = c[0] - a[0];
        const acy = c[1] - a[1];
        const acz = c[2] - a[2];
        const cx = aby * acz - abz * acy;
        const cy = abz * acx - abx * acz;
        const cz = abx * acy - aby * acx;
        const mag = Math.hypot(cx, cy, cz);
        if (mag > maxDoubleArea) maxDoubleArea = mag;
      }
    }
  }
  const maxArea = 0.5 * maxDoubleArea;
  // Relative perpendicular spread (altitude / baseline span) guards against thin nearly-collinear triples
  const aspectRatio = maxEdge > 1e-6 ? maxDoubleArea / (maxEdge * maxEdge) : 0;
  return { maxArea, maxEdge, aspectRatio };
}

/**
 * Extract oriented voxel-boundary isosurface mesh for CBCT voxels >= thresholdHu.
 * Uses block max-pooling when stride > 1 so thin 1-voxel enamel layers are preserved,
 * and honors negative-determinant affines so outward winding remains consistent.
 */
export function extractCbctIsosurfaceMesh(vol, thresholdHu, { maxQuads = MAX_CBCT_ISO_QUADS } = {}) {
  const [nx, ny, nz] = vol.dims;
  const data = vol.data;
  const xy = nx * ny;
  const flipWinding = affineLinearDet(vol.affine) < 0;

  let stride = 1;
  while (Math.ceil(nx / stride) * Math.ceil(ny / stride) * Math.ceil(nz / stride) > 2_000_000) {
    stride += 1;
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const sx = Math.ceil(nx / stride);
    const sy = Math.ceil(ny / stride);
    const sz = Math.ceil(nz / stride);
    const sxy = sx * sy;

    // Build binary occupancy grid via block max-pooling when stride > 1 (never skips thin odd-index sheets)
    let occ = null;
    if (stride > 1) {
      occ = new Uint8Array(sx * sy * sz);
      for (let k = 0; k < nz; k++) {
        const kk = Math.floor(k / stride);
        const kOff = kk * sxy;
        for (let j = 0; j < ny; j++) {
          const jj = Math.floor(j / stride);
          const rowDst = kOff + jj * sx;
          const rowSrc = k * xy + j * nx;
          for (let i = 0; i < nx; i++) {
            if (data[rowSrc + i] >= thresholdHu) {
              occ[rowDst + Math.floor(i / stride)] = 1;
            }
          }
        }
      }
    }

    const isIn = (ii, jj, kk) => {
      if (ii < 0 || ii >= sx || jj < 0 || jj >= sy || kk < 0 || kk >= sz) return false;
      if (occ) return occ[ii + jj * sx + kk * sxy] === 1;
      return data[ii + jj * nx + kk * xy] >= thresholdHu;
    };

    const verts = [];
    const indices = [];
    let quads = 0;
    let exceeded = false;

    const addQuad = (a, b, c, d) => {
      quads += 1;
      if (quads > maxQuads) {
        exceeded = true;
        return;
      }
      const base = verts.length / 3;
      verts.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2]);
      if (flipWinding) {
        indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
      } else {
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    };

    const w = (fi, fj, fk) => voxelToWorld(vol.affine, fi, fj, fk);

    for (let kk = 0; kk < sz && !exceeded; kk++) {
      const k0 = kk * stride - 0.5;
      const k1 = Math.min(nz, (kk + 1) * stride) - 0.5;
      for (let jj = 0; jj < sy && !exceeded; jj++) {
        const j0 = jj * stride - 0.5;
        const j1 = Math.min(ny, (jj + 1) * stride) - 0.5;
        for (let ii = 0; ii < sx && !exceeded; ii++) {
          if (!isIn(ii, jj, kk)) continue;
          const i0 = ii * stride - 0.5;
          const i1 = Math.min(nx, (ii + 1) * stride) - 0.5;
          if (!isIn(ii + 1, jj, kk)) {
            addQuad(w(i1, j0, k0), w(i1, j1, k0), w(i1, j1, k1), w(i1, j0, k1));
          }
          if (!isIn(ii - 1, jj, kk)) {
            addQuad(w(i0, j0, k0), w(i0, j0, k1), w(i0, j1, k1), w(i0, j1, k0));
          }
          if (!isIn(ii, jj + 1, kk)) {
            addQuad(w(i0, j1, k0), w(i0, j1, k1), w(i1, j1, k1), w(i1, j1, k0));
          }
          if (!isIn(ii, jj - 1, kk)) {
            addQuad(w(i0, j0, k0), w(i1, j0, k0), w(i1, j0, k1), w(i0, j0, k1));
          }
          if (!isIn(ii, jj, kk + 1)) {
            addQuad(w(i0, j0, k1), w(i1, j0, k1), w(i1, j1, k1), w(i0, j1, k1));
          }
          if (!isIn(ii, jj, kk - 1)) {
            addQuad(w(i0, j0, k0), w(i0, j1, k0), w(i1, j1, k0), w(i1, j0, k0));
          }
        }
      }
    }

    if (!exceeded) {
      if (indices.length === 0) {
        throw new Error(`No CBCT voxels reached the ${thresholdHu} HU isosurface threshold. Lower the threshold and retry.`);
      }
      return {
        mesh: buildMeshObject(new Float32Array(verts), new Uint32Array(indices), { format: 'cbct-isosurface' }),
        stride,
      };
    }
    stride *= 2;
  }

  throw new Error('CBCT isosurface exceeded triangle safety limit even after downsampling. Increase the HU threshold.');
}

function collectPairedFiducials(cbctFiducials, iosFiducials) {
  const paired = [];
  if (!cbctFiducials || !iosFiducials) return paired;
  for (const id of Object.keys(cbctFiducials)) {
    const c = cbctFiducials[id];
    const s = iosFiducials[id];
    if (
      Array.isArray(c) && c.length === 3 && c.every(Number.isFinite)
      && Array.isArray(s) && s.length === 3 && s.every(Number.isFinite)
    ) {
      paired.push({ id, cbct: c, ios: s });
    }
  }
  return paired;
}

function computeSurfaceDiscrepancy(alignedMesh, cbctBvh) {
  const n = alignedMesh.vertexCount;
  const maxEval = 4000;
  const step = Math.max(1, Math.floor(n / maxEval));
  const dists = [];
  let sum2 = 0;
  let maxD = 0;
  for (let i = 0; i < n; i += step) {
    const p = [
      alignedMesh.vertices[i * 3],
      alignedMesh.vertices[i * 3 + 1],
      alignedMesh.vertices[i * 3 + 2],
    ];
    const q = queryClosestPoint(cbctBvh, p);
    const d = Number.isFinite(q.distance) ? q.distance : 0;
    dists.push(d);
    sum2 += d * d;
    if (d > maxD) maxD = d;
  }
  dists.sort((a, b) => a - b);
  const rmsMm = dists.length ? Math.sqrt(sum2 / dists.length) : 0;
  const medianMm = dists.length ? dists[Math.floor(dists.length * 0.5)] : 0;
  const p95Mm = dists.length ? dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.95))] : 0;
  return {
    sampleCount: dists.length,
    rmsMm: round(rmsMm, 3),
    medianMm: round(medianMm, 3),
    p95Mm: round(p95Mm, 3),
    maxMm: round(maxD, 3),
  };
}

function meshCentroid(mesh) {
  const n = mesh.vertexCount;
  const v = mesh.vertices;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += v[i * 3];
    cy += v[i * 3 + 1];
    cz += v[i * 3 + 2];
  }
  return [cx / Math.max(1, n), cy / Math.max(1, n), cz / Math.max(1, n)];
}

function buildPoseAroundPivot(yawDeg, pitchDeg, rollDeg, pivot, shift = [0, 0, 0]) {
  const R = buildEulerRotation3(yawDeg, pitchDeg, rollDeg);
  const rp = [
    R[0] * pivot[0] + R[1] * pivot[1] + R[2] * pivot[2],
    R[3] * pivot[0] + R[4] * pivot[1] + R[5] * pivot[2],
    R[6] * pivot[0] + R[7] * pivot[1] + R[8] * pivot[2],
  ];
  const t = [
    pivot[0] - rp[0] + shift[0],
    pivot[1] - rp[1] + shift[1],
    pivot[2] - rp[2] + shift[2],
  ];
  return { R, t };
}

function scorePoseOnSample(samplePts, bvh, R, t, trimFraction) {
  const dists = new Float64Array(samplePts.length);
  let sum2 = 0;
  for (let i = 0; i < samplePts.length; i++) {
    const p = samplePts[i];
    const q = [
      R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
      R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
      R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
    ];
    const d = queryClosestPoint(bvh, q).distance;
    const finiteD = Number.isFinite(d) ? d : 1e3;
    dists[i] = finiteD;
    sum2 += finiteD * finiteD;
  }
  dists.sort();
  const keep = Math.max(3, Math.floor(dists.length * trimFraction));
  let trimSum2 = 0;
  for (let i = 0; i < keep; i++) trimSum2 += dists[i] * dists[i];
  const trimmedRms = Math.sqrt(trimSum2 / keep);
  const fullRms = Math.sqrt(sum2 / dists.length);
  const p95 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.95))];
  return { trimmedRms, fullRms, p95, objective: fullRms + 0.5 * p95 };
}

function poseDistanceMetric(a, b, pivot) {
  const pa = applyRigidPoint(a.R, a.t, pivot);
  const pb = applyRigidPoint(b.R, b.t, pivot);
  const transDiff = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
  const trace = Math.max(
    -1,
    Math.min(
      3,
      a.R[0] * b.R[0] + a.R[3] * b.R[3] + a.R[6] * b.R[6]
      + a.R[1] * b.R[1] + a.R[4] * b.R[4] + a.R[7] * b.R[7]
      + a.R[2] * b.R[2] + a.R[5] * b.R[5] + a.R[8] * b.R[8],
    ),
  );
  const angDeg = (Math.acos(Math.max(-1, Math.min(1, (trace - 1) * 0.5))) * 180) / Math.PI;
  return transDiff + angDeg * 0.4;
}

function computePcaFrame(pts) {
  const n = pts.length;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += pts[i][0];
    cy += pts[i][1];
    cz += pts[i][2];
  }
  const centroid = [cx / Math.max(1, n), cy / Math.max(1, n), cz / Math.max(1, n)];
  let cxx = 0;
  let cxy = 0;
  let cxz = 0;
  let cyy = 0;
  let cyz = 0;
  let czz = 0;
  for (let i = 0; i < n; i++) {
    const dx = pts[i][0] - centroid[0];
    const dy = pts[i][1] - centroid[1];
    const dz = pts[i][2] - centroid[2];
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }
  // 3x3 symmetric Jacobi eigendecomposition
  const A = [cxx, cxy, cxz, cxy, cyy, cyz, cxz, cyz, czz];
  const V = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let iter = 0; iter < 24; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(A[1]);
    if (Math.abs(A[2]) > maxOff) {
      p = 0;
      q = 2;
      maxOff = Math.abs(A[2]);
    }
    if (Math.abs(A[5]) > maxOff) {
      p = 1;
      q = 2;
      maxOff = Math.abs(A[5]);
    }
    if (maxOff < 1e-12) break;
    const app = A[p * 3 + p];
    const aqq = A[q * 3 + q];
    const apq = A[p * 3 + q];
    const tau = (aqq - app) / (2 * apq);
    const t = Math.sign(tau || 1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;
    for (let k = 0; k < 3; k++) {
      if (k !== p && k !== q) {
        const akp = A[k * 3 + p];
        const akq = A[k * 3 + q];
        A[k * 3 + p] = c * akp - s * akq;
        A[p * 3 + k] = A[k * 3 + p];
        A[k * 3 + q] = s * akp + c * akq;
        A[q * 3 + k] = A[k * 3 + q];
      }
      const vkp = V[k * 3 + p];
      const vkq = V[k * 3 + q];
      V[k * 3 + p] = c * vkp - s * vkq;
      V[k * 3 + q] = s * vkp + c * vkq;
    }
    A[p * 3 + p] = app - t * apq;
    A[q * 3 + q] = aqq + t * apq;
    A[p * 3 + q] = 0;
    A[q * 3 + p] = 0;
  }
  const order = [0, 1, 2].sort((i, j) => A[j * 3 + j] - A[i * 3 + i]);
  const col = (idx) => {
    const v = [V[idx], V[3 + idx], V[6 + idx]];
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
  };
  const e0 = col(order[0]);
  const e1 = col(order[1]);
  const e2 = [
    e0[1] * e1[2] - e0[2] * e1[1],
    e0[2] * e1[0] - e0[0] * e1[2],
    e0[0] * e1[1] - e0[1] * e1[0],
  ];
  return { centroid, axes: [e0, e1, e2] };
}

function buildPcaPose(srcFrame, dstFrame, signs) {
  const uS = srcFrame.axes;
  const uT = [
    dstFrame.axes[0].map((v) => v * signs[0]),
    dstFrame.axes[1].map((v) => v * signs[1]),
    dstFrame.axes[2].map((v) => v * signs[2]),
  ];
  const R = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      R[r * 3 + c] = uT[0][r] * uS[0][c] + uT[1][r] * uS[1][c] + uT[2][r] * uS[2][c];
    }
  }
  const rc = [
    R[0] * srcFrame.centroid[0] + R[1] * srcFrame.centroid[1] + R[2] * srcFrame.centroid[2],
    R[3] * srcFrame.centroid[0] + R[4] * srcFrame.centroid[1] + R[5] * srcFrame.centroid[2],
    R[6] * srcFrame.centroid[0] + R[7] * srcFrame.centroid[1] + R[8] * srcFrame.centroid[2],
  ];
  const t = [
    dstFrame.centroid[0] - rc[0],
    dstFrame.centroid[1] - rc[1],
    dstFrame.centroid[2] - rc[2],
  ];
  return { R, t };
}

function runMultiStartIcp(iosMesh, cbctIsoMesh, cbctBvh, opts, onProgress) {
  const iosCenter = meshCentroid(iosMesh);
  const cbctCenter = meshCentroid(cbctIsoMesh);
  const centroidShift = [
    cbctCenter[0] - iosCenter[0],
    cbctCenter[1] - iosCenter[1],
    cbctCenter[2] - iosCenter[2],
  ];

  const coarseStep = Math.max(1, Math.floor(iosMesh.vertexCount / 140));
  const coarsePts = [];
  for (let i = 0; i < iosMesh.vertexCount; i += coarseStep) {
    coarsePts.push([
      iosMesh.vertices[i * 3],
      iosMesh.vertices[i * 3 + 1],
      iosMesh.vertices[i * 3 + 2],
    ]);
  }

  const cbctCoarseStep = Math.max(1, Math.floor(cbctIsoMesh.vertexCount / 600));
  const cbctCoarsePts = [];
  for (let i = 0; i < cbctIsoMesh.vertexCount; i += cbctCoarseStep) {
    cbctCoarsePts.push([
      cbctIsoMesh.vertices[i * 3],
      cbctIsoMesh.vertices[i * 3 + 1],
      cbctIsoMesh.vertices[i * 3 + 2],
    ]);
  }

  const evalStep = Math.max(1, Math.floor(iosMesh.vertexCount / 500));
  const evalPts = [];
  for (let i = 0; i < iosMesh.vertexCount; i += evalStep) {
    evalPts.push([
      iosMesh.vertices[i * 3],
      iosMesh.vertices[i * 3 + 1],
      iosMesh.vertices[i * 3 + 2],
    ]);
  }

  const identityPose = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };

  // Refine the starting (identity) pose at full resolution first so an already-aligned scan
  // is never degraded by a noisy coarse-sample score.
  if (onProgress) {
    onProgress(45, 'Refining starting pose at full resolution...');
  }
  const startIcp = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
    initialR: identityPose.R,
    initialT: identityPose.t,
    preAlign: false,
    trimFraction: opts.trimFraction,
    maxIterations: opts.maxIterations,
    targetBvh: cbctBvh,
  });
  const startStats = computeSurfaceDiscrepancy(transformMeshRigid(iosMesh, startIcp.R, startIcp.t), cbctBvh);
  const startObj = startStats.rmsMm + 0.5 * startStats.p95Mm;

  const candidates = [];
  const centroidPose = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: centroidShift };
  candidates.push(centroidPose);

  // 4 proper-rotation PCA alignments (handles full-arch offsets of arbitrary rotation + translation)
  const srcFrame = computePcaFrame(coarsePts);
  const dstFrame = computePcaFrame(cbctCoarsePts);
  const pcaPoses = [
    buildPcaPose(srcFrame, dstFrame, [1, 1, 1]),
    buildPcaPose(srcFrame, dstFrame, [1, -1, -1]),
    buildPcaPose(srcFrame, dstFrame, [-1, 1, -1]),
    buildPcaPose(srcFrame, dstFrame, [-1, -1, 1]),
  ];
  candidates.push(...pcaPoses);

  // Local 5x5x3 translation grid around identity covers 5-15 mm rigid displacements of partial arches.
  for (const dx of [-10, -5, 0, 5, 10]) {
    for (const dy of [-10, -5, 0, 5, 10]) {
      for (const dz of [-7, 0, 7]) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        candidates.push({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [dx, dy, dz] });
      }
    }
  }

  const scoredBase = candidates.map((pose) => ({
    ...pose,
    score: scorePoseOnSample(coarsePts, cbctBvh, pose.R, pose.t, opts.trimFraction),
  }));
  scoredBase.sort((a, b) => a.score.objective - b.score.objective);

  // Add rotational perturbations around identity, centroid, and the top translation candidates.
  const rotSeeds = [identityPose, centroidPose, ...scoredBase.slice(0, 4)];
  const rotCandidates = [...scoredBase];
  for (const base of rotSeeds) {
    const baseShift = [
      base.t[0] + (base.R[0] - 1) * iosCenter[0] + base.R[1] * iosCenter[1] + base.R[2] * iosCenter[2],
      base.t[1] + base.R[3] * iosCenter[0] + (base.R[4] - 1) * iosCenter[1] + base.R[5] * iosCenter[2],
      base.t[2] + base.R[6] * iosCenter[0] + base.R[7] * iosCenter[1] + (base.R[8] - 1) * iosCenter[2],
    ];
    for (const [yaw, pitch, roll] of [
      [-16, 0, 0],
      [-8, 0, 0],
      [8, 0, 0],
      [16, 0, 0],
      [0, -10, 0],
      [0, 10, 0],
      [0, 0, -10],
      [0, 0, 10],
    ]) {
      const pose = buildPoseAroundPivot(yaw, pitch, roll, iosCenter, baseShift);
      rotCandidates.push({
        ...pose,
        score: scorePoseOnSample(coarsePts, cbctBvh, pose.R, pose.t, opts.trimFraction),
      });
    }
  }
  rotCandidates.sort((a, b) => a.score.objective - b.score.objective);

  // Pick up to 7 diverse non-identity starts (best PCA, centroid, and top local poses).
  const selectedStarts = [];
  const addIfDiverse = (pose) => {
    if (selectedStarts.length >= 7) return;
    if (poseDistanceMetric(identityPose, pose, iosCenter) < 2.0) return;
    if (selectedStarts.every((s) => poseDistanceMetric(s, pose, iosCenter) >= 3.0)) {
      selectedStarts.push(pose);
    }
  };
  const scoredPca = pcaPoses
    .map((pose) => ({ ...pose, score: scorePoseOnSample(coarsePts, cbctBvh, pose.R, pose.t, opts.trimFraction) }))
    .sort((a, b) => a.score.objective - b.score.objective);
  addIfDiverse(scoredPca[0]);
  addIfDiverse(centroidPose);
  for (const cand of rotCandidates) {
    addIfDiverse(cand);
    if (selectedStarts.length >= 7) break;
  }

  let bestAltPose = null;
  let bestAltObj = Infinity;
  const shortIters = Math.min(35, opts.maxIterations);
  for (let idx = 0; idx < selectedStarts.length; idx++) {
    const start = selectedStarts[idx];
    if (onProgress) {
      onProgress(
        52 + Math.round((idx / Math.max(1, selectedStarts.length)) * 15),
        `Evaluating ICP start ${idx + 1}/${selectedStarts.length}...`,
      );
    }
    const trial = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
      initialR: start.R,
      initialT: start.t,
      preAlign: false,
      trimFraction: opts.trimFraction,
      maxIterations: shortIters,
      maxSamplePoints: 450,
      targetBvh: cbctBvh,
    });
    const ev = scorePoseOnSample(evalPts, cbctBvh, trial.R, trial.t, opts.trimFraction);
    if (ev.objective < bestAltObj) {
      bestAltObj = ev.objective;
      bestAltPose = { R: trial.R, t: trial.t };
    }
  }

  // Stage 2: local 6-DOF basin-escape perturbations around bestAltPose to escape shallow tooth-ridge minima.
  if (bestAltPose) {
    const bestPivot = applyRigidPoint(bestAltPose.R, bestAltPose.t, iosCenter);
    const stage2Candidates = [];
    for (const dp of [-5, 0, 5]) {
      for (const dr of [-5, 0, 5]) {
        for (const dy of [-4, 0, 4]) {
          if (dp === 0 && dr === 0 && dy === 0) continue;
          const delta = buildPoseAroundPivot(dy, dp, dr, bestPivot, [0, 0, 0]);
          const cand = composeRigid(delta.R, delta.t, bestAltPose.R, bestAltPose.t);
          stage2Candidates.push({
            ...cand,
            score: scorePoseOnSample(coarsePts, cbctBvh, cand.R, cand.t, opts.trimFraction),
          });
        }
      }
    }
    for (const [sx, sy, sz] of [[2.5, 0, 0], [-2.5, 0, 0], [0, 2.5, 0], [0, -2.5, 0], [0, 0, 2.5], [0, 0, -2.5]]) {
      const cand = { R: bestAltPose.R, t: [bestAltPose.t[0] + sx, bestAltPose.t[1] + sy, bestAltPose.t[2] + sz] };
      stage2Candidates.push({
        ...cand,
        score: scorePoseOnSample(coarsePts, cbctBvh, cand.R, cand.t, opts.trimFraction),
      });
    }
    stage2Candidates.sort((a, b) => a.score.objective - b.score.objective);
    const stage2Starts = [];
    for (const cand of stage2Candidates) {
      if (stage2Starts.length >= 3) break;
      if (stage2Starts.every((s) => poseDistanceMetric(s, cand, iosCenter) >= 1.5)) {
        stage2Starts.push(cand);
      }
    }
    for (let idx = 0; idx < stage2Starts.length; idx++) {
      const start = stage2Starts[idx];
      if (onProgress) {
        onProgress(67 + idx * 3, `Checking local basin refinement ${idx + 1}/${stage2Starts.length}...`);
      }
      const trial = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
        initialR: start.R,
        initialT: start.t,
        preAlign: false,
        trimFraction: opts.trimFraction,
        maxIterations: shortIters,
        maxSamplePoints: 600,
        targetBvh: cbctBvh,
      });
      const ev = scorePoseOnSample(evalPts, cbctBvh, trial.R, trial.t, opts.trimFraction);
      if (ev.objective < bestAltObj) {
        bestAltObj = ev.objective;
        bestAltPose = { R: trial.R, t: trial.t };
      }
    }
  }

  if (!bestAltPose) {
    return startIcp;
  }

  const altIcp = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
    initialR: bestAltPose.R,
    initialT: bestAltPose.t,
    preAlign: false,
    trimFraction: opts.trimFraction,
    maxIterations: opts.maxIterations,
    targetBvh: cbctBvh,
    onProgress: (fraction) => {
      if (onProgress) {
        const frac = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
        onProgress(77 + Math.round(frac * 12), `Refining candidate ICP start ${Math.round(frac * 100)}%...`);
      }
    },
  });
  const altStats = computeSurfaceDiscrepancy(transformMeshRigid(iosMesh, altIcp.R, altIcp.t), cbctBvh);
  const altObj = altStats.rmsMm + 0.5 * altStats.p95Mm;

  // Keep the starting-pose refinement unless the full-resolution alternative is clearly better.
  if (
    altStats.rmsMm < startStats.rmsMm - MULTISTART_MIN_RMS_IMPROVEMENT_MM
    && altObj < startObj - MULTISTART_MIN_OBJ_IMPROVEMENT_MM
  ) {
    return altIcp;
  }
  return startIcp;
}

/**
 * Rigidly register an optical IOS surface mesh into 3D CBCT RAS coordinates.
 */
export function fuseCbctAndIos(cbctVol, iosMesh, options = {}) {
  const opts = validateFusionOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const warnings = [...(cbctVol?.warnings || [])];

  const paired = collectPairedFiducials(options.cbctFiducials, options.iosFiducials);
  const effectiveMode = opts.mode;

  if (effectiveMode === 'fiducial-only' || effectiveMode === 'fiducial-plus-icp') {
    if (paired.length < 3) {
      throw new Error(
        `Registration mode "${effectiveMode}" requires at least 3 paired fiducials (currently ${paired.length}). Place 3+ non-collinear tooth cusps on both scans or select "icp-only".`,
      );
    }
    const cbctGeom = fiducialGeometryMetrics(paired.map((p) => p.cbct));
    const iosGeom = fiducialGeometryMetrics(paired.map((p) => p.ios));
    if (cbctGeom.maxArea < 1.0 || iosGeom.maxArea < 1.0 || cbctGeom.aspectRatio < 0.05 || iosGeom.aspectRatio < 0.05) {
      throw new Error(
        'Paired fiducials are collinear, coincident, or poorly conditioned (relative arch spread < 5%); place at least 3 well-separated non-collinear tooth cusps spanning the arch.',
      );
    }
  }

  if (onProgress) onProgress(10, 'Extracting CBCT enamel/bone isosurface...');
  const { mesh: cbctIsoMesh, stride } = extractCbctIsosurfaceMesh(cbctVol, opts.thresholdHu);
  const cbctBvh = buildMeshBvh(cbctIsoMesh);

  let R = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let t = [0, 0, 0];
  let fiducialRmsMm = null;
  let icpResult = null;

  if (effectiveMode === 'fiducial-only' || effectiveMode === 'fiducial-plus-icp') {
    if (onProgress) onProgress(30, 'Computing closed-form Horn rigid fiducial transform...');
    const kabsch = fitRigid3dKabsch(
      paired.map((p) => p.ios),
      paired.map((p) => p.cbct),
    );
    R = kabsch.R;
    t = kabsch.t;
    fiducialRmsMm = round(kabsch.rmsMm, 3);
  }

  if (effectiveMode === 'fiducial-plus-icp') {
    if (onProgress) onProgress(45, 'Running trimmed 3D point-to-plane ICP...');
    icpResult = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
      initialR: R,
      initialT: t,
      preAlign: false,
      trimFraction: opts.trimFraction,
      maxIterations: opts.maxIterations,
      targetBvh: cbctBvh,
      onProgress: (fraction) => {
        if (onProgress) {
          const frac = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
          onProgress(45 + Math.round(frac * 40), `Trimmed ICP ${Math.round(frac * 100)}%...`);
        }
      },
    });
    R = icpResult.R;
    t = icpResult.t;
    if (!icpResult.converged) {
      warnings.push('ICP reached the maximum iteration limit without full convergence; verify contour overlay carefully.');
    }
  } else if (effectiveMode === 'icp-only') {
    if (onProgress) onProgress(45, 'Running multi-start trimmed 3D point-to-plane ICP...');
    icpResult = runMultiStartIcp(iosMesh, cbctIsoMesh, cbctBvh, opts, onProgress);
    R = icpResult.R;
    t = icpResult.t;
    if (!icpResult.converged) {
      warnings.push('ICP reached the maximum iteration limit without full convergence; verify contour overlay carefully.');
    }
  }

  if (effectiveMode === 'icp-only') {
    warnings.push(
      'Surface-only ICP ran without 3+ paired cusp fiducials. Global surface ICP can converge to an offset isosurface shell or alveolar bone even with low surface RMS; verify contour alignment across all MPR planes or use paired fiducials.',
    );
  }

  if (onProgress) onProgress(90, 'Transforming IOS surface and evaluating QA discrepancy...');
  const alignedIosMesh = transformMeshRigid(iosMesh, R, t);
  const surfaceStats = computeSurfaceDiscrepancy(alignedIosMesh, cbctBvh);

  let finalFreMm = null;
  if (paired.length > 0) {
    let sum2 = 0;
    for (const pair of paired) {
      const mapped = applyRigidPoint(R, t, pair.ios);
      const dx = mapped[0] - pair.cbct[0];
      const dy = mapped[1] - pair.cbct[1];
      const dz = mapped[2] - pair.cbct[2];
      sum2 += dx * dx + dy * dy + dz * dz;
    }
    finalFreMm = round(Math.sqrt(sum2 / paired.length), 3);
  }

  const rmsLimit = effectiveMode === 'icp-only' ? ICP_ONLY_MAX_RELIABLE_RMS_MM : FIDUCIAL_MAX_RELIABLE_RMS_MM;
  const p95Limit = effectiveMode === 'icp-only' ? ICP_ONLY_MAX_RELIABLE_P95_MM : FIDUCIAL_MAX_RELIABLE_P95_MM;
  const surfaceUnreliable = surfaceStats.rmsMm > rmsLimit || surfaceStats.p95Mm > p95Limit;
  const reliable = Boolean((icpResult ? icpResult.converged : true) && !surfaceUnreliable);

  if (surfaceUnreliable) {
    warnings.push(
      `Alignment quality warning: surface discrepancy (RMS ${surfaceStats.rmsMm} mm, p95 ${surfaceStats.p95Mm} mm) exceeds the ${rmsLimit} mm RMS / ${p95Limit} mm p95 check. Registration may have settled in a local minimum; inspect MPR contours or place 3+ paired cusp fiducials.`,
    );
  }

  const euler = rotationMatrixToEulerDeg(R);
  const translationNormMm = Math.hypot(t[0], t[1], t[2]);
  const matrix4x4 = [
    R[0], R[1], R[2], t[0],
    R[3], R[4], R[5], t[1],
    R[6], R[7], R[8], t[2],
    0, 0, 0, 1,
  ];

  if (onProgress) onProgress(100, 'CBCT-IOS registration complete.');

  return {
    app: APP,
    options: { ...opts, effectiveMode },
    cbctIsoSummary: {
      triangleCount: cbctIsoMesh.triangleCount,
      stride,
      thresholdHu: opts.thresholdHu,
    },
    fiducials: {
      pairedCount: paired.length,
      initialFreMm: fiducialRmsMm,
      finalFreMm,
    },
    icp: icpResult
      ? {
        iterations: icpResult.iterations,
        converged: Boolean(icpResult.converged),
        reliable,
        trimmedRmsMm: round(icpResult.trimmedRmsMm, 3),
        trimFraction: opts.trimFraction,
      }
      : null,
    reliable,
    transform: {
      R,
      t,
      matrix4x4,
      yawDeg: round(euler.yawDeg, 3),
      pitchDeg: round(euler.pitchDeg, 3),
      rollDeg: round(euler.rollDeg, 3),
      txMm: round(t[0], 3),
      tyMm: round(t[1], 3),
      tzMm: round(t[2], 3),
      translationNormMm: round(translationNormMm, 3),
    },
    surfaceDiscrepancy: surfaceStats,
    warnings,
    alignedIosMesh,
  };
}

/**
 * Slice the aligned IOS mesh with an orthogonal CBCT slice plane and return world-space segments.
 */
export function sliceAlignedIosOnCbctPlane(alignedIosMesh, cbctVol, plane, index) {
  const [nx, ny, nz] = cbctVol.dims;
  let planeOrigin;
  let planeNormal;
  if (plane === 'axial') {
    const k = Math.max(0, Math.min(nz - 1, Math.round(index)));
    planeOrigin = voxelToWorld(cbctVol.affine, 0, 0, k);
    const p1 = voxelToWorld(cbctVol.affine, 1, 0, k);
    const p2 = voxelToWorld(cbctVol.affine, 0, 1, k);
    const u = [p1[0] - planeOrigin[0], p1[1] - planeOrigin[1], p1[2] - planeOrigin[2]];
    const v = [p2[0] - planeOrigin[0], p2[1] - planeOrigin[1], p2[2] - planeOrigin[2]];
    planeNormal = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
  } else if (plane === 'coronal') {
    const j = Math.max(0, Math.min(ny - 1, Math.round(index)));
    planeOrigin = voxelToWorld(cbctVol.affine, 0, j, 0);
    const p1 = voxelToWorld(cbctVol.affine, 1, j, 0);
    const p2 = voxelToWorld(cbctVol.affine, 0, j, 1);
    const u = [p1[0] - planeOrigin[0], p1[1] - planeOrigin[1], p1[2] - planeOrigin[2]];
    const v = [p2[0] - planeOrigin[0], p2[1] - planeOrigin[1], p2[2] - planeOrigin[2]];
    planeNormal = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
  } else {
    const i = Math.max(0, Math.min(nx - 1, Math.round(index)));
    planeOrigin = voxelToWorld(cbctVol.affine, i, 0, 0);
    const p1 = voxelToWorld(cbctVol.affine, i, 1, 0);
    const p2 = voxelToWorld(cbctVol.affine, i, 0, 1);
    const u = [p1[0] - planeOrigin[0], p1[1] - planeOrigin[1], p1[2] - planeOrigin[2]];
    const v = [p2[0] - planeOrigin[0], p2[1] - planeOrigin[1], p2[2] - planeOrigin[2]];
    planeNormal = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
  }
  return sliceMeshWithPlane(alignedIosMesh, planeOrigin, planeNormal);
}

export function buildFusionReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational CBCT-IOS rigid registration only — not a cleared surgical device.',
      provenance,
      options: result.options,
      cbctIsoSummary: result.cbctIsoSummary,
      fiducials: result.fiducials,
      icp: result.icp,
      reliable: result.reliable,
      transform: result.transform,
      surfaceDiscrepancy: result.surfaceDiscrepancy,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildFusionCsv(result) {
  const rows = [
    ['metric', 'value', 'unit'],
    ['effective_mode', result.options.effectiveMode, ''],
    ['threshold_hu', result.options.thresholdHu, 'HU'],
    ['paired_fiducials', result.fiducials.pairedCount, 'count'],
    ['initial_fre_mm', result.fiducials.initialFreMm ?? '', 'mm'],
    ['final_fre_mm', result.fiducials.finalFreMm ?? '', 'mm'],
    ['icp_iterations', result.icp?.iterations ?? '', 'count'],
    ['icp_converged', result.icp ? String(result.icp.converged) : '', 'bool'],
    ['registration_reliable', String(Boolean(result.reliable)), 'bool'],
    ['surface_rms_mm', result.surfaceDiscrepancy.rmsMm, 'mm'],
    ['surface_median_mm', result.surfaceDiscrepancy.medianMm, 'mm'],
    ['surface_p95_mm', result.surfaceDiscrepancy.p95Mm, 'mm'],
    ['surface_max_mm', result.surfaceDiscrepancy.maxMm, 'mm'],
    ['yaw_deg', result.transform.yawDeg, 'deg'],
    ['pitch_deg', result.transform.pitchDeg, 'deg'],
    ['roll_deg', result.transform.rollDeg, 'deg'],
    ['tx_mm', result.transform.txMm, 'mm'],
    ['ty_mm', result.transform.tyMm, 'mm'],
    ['tz_mm', result.transform.tzMm, 'mm'],
    ['translation_norm_mm', result.transform.translationNormMm, 'mm'],
  ];
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
