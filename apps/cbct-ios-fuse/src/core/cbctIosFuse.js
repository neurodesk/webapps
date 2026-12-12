import {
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

/**
 * Extract oriented voxel-boundary isosurface mesh for CBCT voxels >= thresholdHu.
 * Automatically increases voxel stride on large volumes to stay within memory and triangle budgets.
 */
export function extractCbctIsosurfaceMesh(vol, thresholdHu, { maxQuads = MAX_CBCT_ISO_QUADS } = {}) {
  const [nx, ny, nz] = vol.dims;
  const data = vol.data;
  const xy = nx * ny;

  let stride = 1;
  while (Math.ceil(nx / stride) * Math.ceil(ny / stride) * Math.ceil(nz / stride) > 2_000_000) {
    stride += 1;
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const sx = Math.ceil(nx / stride);
    const sy = Math.ceil(ny / stride);
    const sz = Math.ceil(nz / stride);
    const half = 0.5 * stride;

    const isIn = (ii, jj, kk) => {
      if (ii < 0 || ii >= sx || jj < 0 || jj >= sy || kk < 0 || kk >= sz) return false;
      const i = Math.min(nx - 1, ii * stride);
      const j = Math.min(ny - 1, jj * stride);
      const k = Math.min(nz - 1, kk * stride);
      return data[i + j * nx + k * xy] >= thresholdHu;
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
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    const w = (fi, fj, fk) => voxelToWorld(vol.affine, fi, fj, fk);

    for (let kk = 0; kk < sz && !exceeded; kk++) {
      const k = kk * stride;
      for (let jj = 0; jj < sy && !exceeded; jj++) {
        const j = jj * stride;
        for (let ii = 0; ii < sx && !exceeded; ii++) {
          if (!isIn(ii, jj, kk)) continue;
          const i = ii * stride;
          if (!isIn(ii + 1, jj, kk)) {
            addQuad(w(i + half, j - half, k - half), w(i + half, j + half, k - half), w(i + half, j + half, k + half), w(i + half, j - half, k + half));
          }
          if (!isIn(ii - 1, jj, kk)) {
            addQuad(w(i - half, j - half, k - half), w(i - half, j - half, k + half), w(i - half, j + half, k + half), w(i - half, j + half, k - half));
          }
          if (!isIn(ii, jj + 1, kk)) {
            addQuad(w(i - half, j + half, k - half), w(i - half, j + half, k + half), w(i + half, j + half, k + half), w(i + half, j + half, k - half));
          }
          if (!isIn(ii, jj - 1, kk)) {
            addQuad(w(i - half, j - half, k - half), w(i + half, j - half, k - half), w(i + half, j - half, k + half), w(i - half, j - half, k + half));
          }
          if (!isIn(ii, jj, kk + 1)) {
            addQuad(w(i - half, j - half, k + half), w(i + half, j - half, k + half), w(i + half, j + half, k + half), w(i - half, j + half, k + half));
          }
          if (!isIn(ii, jj, kk - 1)) {
            addQuad(w(i - half, j - half, k - half), w(i - half, j + half, k - half), w(i + half, j + half, k - half), w(i + half, j - half, k - half));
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

/**
 * Rigidly register an optical IOS surface mesh into 3D CBCT RAS coordinates.
 */
export function fuseCbctAndIos(cbctVol, iosMesh, options = {}) {
  const opts = validateFusionOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const warnings = [];

  if (onProgress) onProgress(10, 'Extracting CBCT enamel/bone isosurface...');
  const { mesh: cbctIsoMesh, stride } = extractCbctIsosurfaceMesh(cbctVol, opts.thresholdHu);
  const cbctBvh = buildMeshBvh(cbctIsoMesh);

  const paired = collectPairedFiducials(options.cbctFiducials, options.iosFiducials);
  let effectiveMode = opts.mode;

  if (effectiveMode === 'fiducial-only' && paired.length < 3) {
    throw new Error(`Fiducial-only registration requires at least 3 paired fiducials (currently ${paired.length}).`);
  }
  if (effectiveMode === 'fiducial-plus-icp' && paired.length < 3) {
    effectiveMode = 'icp-only';
    warnings.push(
      'Fewer than 3 paired fiducials placed; ran automatic surface-only ICP. Place 3+ cusp fiducials for clinical accuracy.',
    );
  }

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
    fiducialRmsMm = round(kabsch.rmsErrorMm, 3);
  }

  if (effectiveMode === 'fiducial-plus-icp' || effectiveMode === 'icp-only') {
    if (onProgress) onProgress(45, 'Running trimmed 3D point-to-plane ICP...');
    icpResult = runTrimmedIcp3d(iosMesh, cbctIsoMesh, {
      initialR: R,
      initialT: t,
      preAlign: effectiveMode === 'icp-only',
      trimFraction: opts.trimFraction,
      maxIterations: opts.maxIterations,
      targetBvh: cbctBvh,
      onProgress: (iter, total) => {
        if (onProgress) {
          onProgress(45 + Math.round((iter / Math.max(1, total)) * 40), `ICP iteration ${iter}/${total}...`);
        }
      },
    });
    R = icpResult.R;
    t = icpResult.t;
    if (!icpResult.converged) {
      warnings.push('ICP reached the maximum iteration limit without full convergence; verify contour overlay carefully.');
    }
  }

  if (onProgress) onProgress(90, 'Transforming IOS surface and evaluating QA discrepancy...');
  const alignedIosMesh = transformMeshRigid(iosMesh, R, t);
  const surfaceStats = computeSurfaceDiscrepancy(alignedIosMesh, cbctBvh);

  // Re-evaluate fiducial registration error after final rigid transform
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

  if (surfaceStats.rmsMm > 1.5) {
    warnings.push(`Surface-to-CBCT RMS (${surfaceStats.rmsMm} mm) exceeds 1.5 mm; inspect MPR contour alignment.`);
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
        trimmedRmsMm: round(icpResult.trimmedRmsMm, 3),
        trimFraction: opts.trimFraction,
      }
      : null,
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
 * Slice the aligned IOS mesh with an orthogonal CBCT slice plane and return voxel-coordinate segments.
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
