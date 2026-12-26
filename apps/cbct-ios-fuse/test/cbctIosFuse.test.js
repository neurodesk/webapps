import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEulerRotation3,
  buildMeshBvh,
  decodeMeshBytes,
  decodeNiftiVolume,
  generateCbctIosFusePhantom,
  queryClosestPoint,
  runTrimmedIcp3d,
  sha256Hex,
  transformMeshRigid,
} from '@neurodesk/dental-core';
import { isVerifiedFusePhantom, validateFusionOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  buildFusionCsv,
  buildFusionReportJson,
  extractCbctIsosurfaceMesh,
  fuseCbctAndIos,
  sliceAlignedIosOnCbctPlane,
} from '../src/core/cbctIosFuse.js';

test('CBCT-IOS Fuse recovers known rigid offset, reports finite initialFreMm & progress, and slices QA contours', async () => {
  const phantom = await generateCbctIosFusePhantom();
  const cbctSha = await sha256Hex(phantom.cbctNiftiGzBytes);
  const iosSha = await sha256Hex(phantom.iosStlBytes);
  assert.equal(cbctSha, VERIFIED_PHANTOM.cbctSha256);
  assert.equal(iosSha, VERIFIED_PHANTOM.iosSha256);
  assert.equal(
    isVerifiedFusePhantom(
      { name: phantom.cbctFilename, sha256: cbctSha },
      { name: phantom.iosFilename, sha256: iosSha },
    ),
    true,
  );
  assert.equal(
    isVerifiedFusePhantom(
      { name: 'user.nii.gz', sha256: cbctSha },
      { name: phantom.iosFilename, sha256: iosSha },
    ),
    false,
  );

  const cbctVol = await decodeNiftiVolume(phantom.cbctNiftiGzBytes);
  const iosMesh = decodeMeshBytes(phantom.iosStlBytes, phantom.iosFilename);

  const progressEvents = [];
  const res = fuseCbctAndIos(cbctVol, iosMesh, {
    mode: 'fiducial-plus-icp',
    thresholdHu: 1200,
    trimFraction: 0.85,
    maxIterations: 60,
    cbctFiducials: phantom.cbctFiducials,
    iosFiducials: phantom.iosFiducials,
    onProgress: (pct, msg) => progressEvents.push({ pct, msg }),
  });

  assert.equal(res.options.effectiveMode, 'fiducial-plus-icp');
  assert.equal(res.fiducials.pairedCount, 4);
  assert.ok(Number.isFinite(res.fiducials.initialFreMm) && res.fiducials.initialFreMm < 0.05);
  assert.ok(Number.isFinite(res.fiducials.finalFreMm) && res.fiducials.finalFreMm < 0.05);
  assert.ok(res.icp.converged);
  assert.ok(progressEvents.length >= 4);
  for (const ev of progressEvents) {
    assert.ok(Number.isFinite(ev.pct) && ev.pct >= 0 && ev.pct <= 100, `nonfinite pct: ${ev.pct}`);
    assert.ok(!/NaN|undefined/.test(ev.msg), `bad progress message: ${ev.msg}`);
  }

  // Verify exact vertex-to-vertex ground-truth recovery
  const recoveredMesh = transformMeshRigid(phantom.offsetIosMesh, res.transform.R, res.transform.t);
  let sum2 = 0;
  const n = phantom.baseMesh.vertexCount;
  for (let i = 0; i < n; i++) {
    const dx = recoveredMesh.vertices[i * 3] - phantom.baseMesh.vertices[i * 3];
    const dy = recoveredMesh.vertices[i * 3 + 1] - phantom.baseMesh.vertices[i * 3 + 1];
    const dz = recoveredMesh.vertices[i * 3 + 2] - phantom.baseMesh.vertices[i * 3 + 2];
    sum2 += dx * dx + dy * dy + dz * dz;
  }
  assert.ok(Math.sqrt(sum2 / n) < 0.05);

  const baseBvh = buildMeshBvh(phantom.baseMesh);
  let surfSum2 = 0;
  for (let i = 0; i < res.alignedIosMesh.vertexCount; i++) {
    const q = queryClosestPoint(baseBvh, [
      res.alignedIosMesh.vertices[i * 3],
      res.alignedIosMesh.vertices[i * 3 + 1],
      res.alignedIosMesh.vertices[i * 3 + 2],
    ]);
    surfSum2 += q.distance * q.distance;
  }
  assert.ok(Math.sqrt(surfSum2 / res.alignedIosMesh.vertexCount) < 0.05);

  const b = res.alignedIosMesh.bounds;
  const zMid = (b.min[2] + b.max[2]) * 0.5;
  const kMid = Math.round((zMid - cbctVol.affine[11]) / cbctVol.affine[10]);
  const sliced = sliceAlignedIosOnCbctPlane(res.alignedIosMesh, cbctVol, 'axial', kMid);
  assert.ok(sliced.segments.length > 20);

  const json = JSON.parse(buildFusionReportJson(res));
  assert.equal(json.app.id, 'cbct-ios-fuse');
  const csv = buildFusionCsv(res);
  assert.match(csv, /surface_rms_mm,/);
});

test('CBCT-IOS Fuse enforces fiducial rank, rejects missing fiducials in fiducial modes, preserves thin sheets on stride > 1, and preserves positive winding on negative-det affines', async () => {
  assert.throws(() => validateFusionOptions({ thresholdHu: 50 }), /thresholdHu/);
  assert.throws(() => validateFusionOptions({ trimFraction: 0.1 }), /trimFraction/);
  assert.throws(() => validateFusionOptions({ mode: 'invalid' }), /Invalid registration mode/);

  const phantom = await generateCbctIosFusePhantom();
  const cbctVol = await decodeNiftiVolume(phantom.cbctNiftiGzBytes);
  const iosMesh = decodeMeshBytes(phantom.iosStlBytes, phantom.iosFilename);

  // Missing fiducials in fiducial-plus-icp MUST throw (no silent fallback)
  assert.throws(
    () => fuseCbctAndIos(cbctVol, iosMesh, { mode: 'fiducial-plus-icp', cbctFiducials: {}, iosFiducials: {} }),
    /requires at least 3 paired fiducials/,
  );

  // Collinear and poorly conditioned skinny-triangle fiducials MUST throw
  const collinear = { a: [0, 0, 0], b: [5, 0, 0], c: [10, 0, 0] };
  assert.throws(
    () => fuseCbctAndIos(cbctVol, iosMesh, { mode: 'fiducial-only', cbctFiducials: collinear, iosFiducials: collinear }),
    /collinear, coincident/,
  );
  const skinny = { a: [0, 0, 0], b: [20, 0, 0], c: [10, 0.4, 0] };
  assert.throws(
    () => fuseCbctAndIos(cbctVol, iosMesh, { mode: 'fiducial-only', cbctFiducials: skinny, iosFiducials: skinny }),
    /collinear, coincident/,
  );

  // Explicit icp-only emits prominent clinical verification warning
  const icpOnlyRes = fuseCbctAndIos(cbctVol, iosMesh, { mode: 'icp-only' });
  assert.equal(icpOnlyRes.options.effectiveMode, 'icp-only');
  assert.ok(icpOnlyRes.warnings.some((w) => /Surface-only ICP ran without 3\+ paired cusp fiducials/.test(w)));

  // Thin 1-voxel enamel sheet at odd index i=65 in 129^3 volume (forces stride=2) must NOT be erased!
  const dims = [129, 129, 129];
  const data = new Int16Array(129 * 129 * 129).fill(-1000);
  for (let k = 50; k <= 78; k++) {
    for (let j = 50; j <= 78; j++) {
      data[65 + j * 129 + k * 129 * 129] = 2000;
    }
  }
  const thinVol = {
    dims,
    data,
    affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  const iso = extractCbctIsosurfaceMesh(thinVol, 1200);
  assert.equal(iso.stride, 2);
  assert.ok(iso.mesh.triangleCount > 100);

  // Negative-determinant affine must produce positive signed volume
  const smallData = new Int16Array(8 * 8 * 8).fill(-1000);
  for (let k = 2; k <= 4; k++) {
    for (let j = 2; j <= 4; j++) {
      for (let i = 2; i <= 4; i++) smallData[i + j * 8 + k * 64] = 2000;
    }
  }
  const negVol = {
    dims: [8, 8, 8],
    data: smallData,
    affine: [-1, 0, 0, 8, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  const negIso = extractCbctIsosurfaceMesh(negVol, 1200);
  let signedVol6 = 0;
  for (let t = 0; t < negIso.mesh.triangleCount; t++) {
    const a = negIso.mesh.indices[t * 3] * 3;
    const b = negIso.mesh.indices[t * 3 + 1] * 3;
    const c = negIso.mesh.indices[t * 3 + 2] * 3;
    const v = negIso.mesh.vertices;
    signedVol6 += v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1])
      + v[a + 1] * (v[b + 2] * v[c] - v[b] * v[c + 2])
      + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  assert.ok(signedVol6 / 6 > 26 && signedVol6 / 6 < 28, `expected +27 mm^3 signed volume, got ${signedVol6 / 6}`);
});

test('Surface-only multi-start ICP preserves an already-aligned pose, recovers an 8 mm offset, and flags misalignments', async () => {
  const phantom = await generateCbctIosFusePhantom();
  const cbctVol = await decodeNiftiVolume(phantom.cbctNiftiGzBytes);
  const baseBvh = buildMeshBvh(phantom.baseMesh);

  // Control: an already-aligned scan keeps the full-resolution starting-pose refinement without degradation
  const { mesh: isoMesh } = extractCbctIsosurfaceMesh(cbctVol, 1200);
  const isoBvh = buildMeshBvh(isoMesh);
  const singleStart = runTrimmedIcp3d(phantom.baseMesh, isoMesh, {
    preAlign: false,
    trimFraction: 0.85,
    maxIterations: 60,
    targetBvh: isoBvh,
  });
  const singleMesh = transformMeshRigid(phantom.baseMesh, singleStart.R, singleStart.t);
  const inPlaceRes = fuseCbctAndIos(cbctVol, phantom.baseMesh, {
    mode: 'icp-only',
    thresholdHu: 1200,
    trimFraction: 0.85,
    maxIterations: 60,
  });
  let inPlaceDrift = 0;
  for (let i = 0; i < inPlaceRes.alignedIosMesh.vertexCount; i++) {
    const err = Math.hypot(
      inPlaceRes.alignedIosMesh.vertices[i * 3] - singleMesh.vertices[i * 3],
      inPlaceRes.alignedIosMesh.vertices[i * 3 + 1] - singleMesh.vertices[i * 3 + 1],
      inPlaceRes.alignedIosMesh.vertices[i * 3 + 2] - singleMesh.vertices[i * 3 + 2],
    );
    if (err > inPlaceDrift) inPlaceDrift = err;
  }
  assert.ok(inPlaceDrift < 1e-3, `expected in-place multi-start to preserve starting-pose refinement, got ${inPlaceDrift.toFixed(4)} mm diff`);
  assert.equal(inPlaceRes.reliable, true);

  const movedR = buildEulerRotation3(8, -5, 4);
  const movedIos = transformMeshRigid(phantom.baseMesh, movedR, [7.5, -4.5, 3.0]);

  const res = fuseCbctAndIos(cbctVol, movedIos, {
    mode: 'icp-only',
    thresholdHu: 1200,
    trimFraction: 0.85,
    maxIterations: 60,
  });

  // Verify surface recovery against true pose (not stuck at identity 8+ mm away)
  let sum2 = 0;
  for (let i = 0; i < res.alignedIosMesh.vertexCount; i++) {
    const q = queryClosestPoint(baseBvh, [
      res.alignedIosMesh.vertices[i * 3],
      res.alignedIosMesh.vertices[i * 3 + 1],
      res.alignedIosMesh.vertices[i * 3 + 2],
    ]);
    sum2 += q.distance * q.distance;
  }
  const surfRms = Math.sqrt(sum2 / res.alignedIosMesh.vertexCount);
  assert.ok(surfRms < 2.0, `expected multi-start ICP surface RMS < 2.0 mm (from >8 mm offset), got ${surfRms.toFixed(3)} mm`);
  assert.ok(res.surfaceDiscrepancy.rmsMm < 0.5, `expected CBCT surface RMS < 0.5 mm, got ${res.surfaceDiscrepancy.rmsMm}`);
  assert.ok(res.surfaceDiscrepancy.p95Mm < 1.0, `expected CBCT surface p95 < 1.0 mm, got ${res.surfaceDiscrepancy.p95Mm}`);
  assert.ok(res.transform.translationNormMm > 5.0, `expected recovered translation > 5 mm, got ${res.transform.translationNormMm}`);
  assert.equal(res.reliable, true);

  // A distorted mesh that cannot fit within reliability thresholds must be marked unreliable with warning
  const stretchedVerts = Float32Array.from(phantom.baseMesh.vertices, (v, idx) => (idx % 3 === 0 ? v * 1.4 : v));
  const distortedIos = { ...phantom.baseMesh, vertices: stretchedVerts };
  const badRes = fuseCbctAndIos(cbctVol, distortedIos, {
    mode: 'icp-only',
    thresholdHu: 1200,
    maxIterations: 20,
  });
  assert.equal(badRes.reliable, false);
  assert.ok(badRes.warnings.some((w) => /Alignment quality warning/i.test(w)));
});
