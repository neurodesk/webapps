import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMeshBvh,
  decodeMeshBytes,
  decodeNiftiVolume,
  generateCbctIosFusePhantom,
  queryClosestPoint,
  sha256Hex,
  transformMeshRigid,
} from '@neurodesk/dental-core';
import { isVerifiedFusePhantom, validateFusionOptions, VERIFIED_PHANTOM } from '../src/config.js';
import {
  buildFusionCsv,
  buildFusionReportJson,
  fuseCbctAndIos,
  sliceAlignedIosOnCbctPlane,
} from '../src/core/cbctIosFuse.js';

test('CBCT-IOS Fuse recovers known rigid offset within 0.05 mm on pinned phantom and slices QA contours', async () => {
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

  const res = fuseCbctAndIos(cbctVol, iosMesh, {
    mode: 'fiducial-plus-icp',
    thresholdHu: 1200,
    trimFraction: 0.85,
    maxIterations: 60,
    cbctFiducials: phantom.cbctFiducials,
    iosFiducials: phantom.iosFiducials,
  });

  assert.equal(res.options.effectiveMode, 'fiducial-plus-icp');
  assert.equal(res.fiducials.pairedCount, 4);
  assert.ok(res.fiducials.finalFreMm < 0.05, `expected FRE < 0.05 mm, got ${res.fiducials.finalFreMm}`);
  assert.ok(res.icp.converged);

  // 1. Verify exact vertex-to-vertex ground-truth recovery using recovered (R, t) on offsetIosMesh
  const recoveredMesh = transformMeshRigid(phantom.offsetIosMesh, res.transform.R, res.transform.t);
  let sum2 = 0;
  const n = phantom.baseMesh.vertexCount;
  for (let i = 0; i < n; i++) {
    const dx = recoveredMesh.vertices[i * 3] - phantom.baseMesh.vertices[i * 3];
    const dy = recoveredMesh.vertices[i * 3 + 1] - phantom.baseMesh.vertices[i * 3 + 1];
    const dz = recoveredMesh.vertices[i * 3 + 2] - phantom.baseMesh.vertices[i * 3 + 2];
    sum2 += dx * dx + dy * dy + dz * dz;
  }
  const trueVertexRms = Math.sqrt(sum2 / n);
  assert.ok(trueVertexRms < 0.05, `expected true vertex recovery RMS < 0.05 mm, got ${trueVertexRms}`);

  assert.ok(Number.isFinite(res.surfaceDiscrepancy.rmsMm) && res.surfaceDiscrepancy.rmsMm > 0);
  assert.ok(res.surfaceDiscrepancy.rmsMm < 1.5, `expected surface RMS < 1.5 mm, got ${res.surfaceDiscrepancy.rmsMm}`);

  // 2. Verify decoded-STL alignedIosMesh lies directly on baseMesh surface (vertex-order independent)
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
  const stlSurfaceRms = Math.sqrt(surfSum2 / res.alignedIosMesh.vertexCount);
  assert.ok(stlSurfaceRms < 0.05, `expected STL surface RMS < 0.05 mm, got ${stlSurfaceRms}`);

  // Verify axial contour slice at the aligned IOS Z-centroid produces segments
  const b = res.alignedIosMesh.bounds;
  const zMid = (b.min[2] + b.max[2]) * 0.5;
  const kMid = Math.round((zMid - cbctVol.affine[11]) / cbctVol.affine[10]);
  const sliced = sliceAlignedIosOnCbctPlane(res.alignedIosMesh, cbctVol, 'axial', kMid);
  assert.ok(sliced.segments.length > 20, `expected >20 contour segments, got ${sliced.segments.length}`);

  const json = JSON.parse(buildFusionReportJson(res));
  assert.equal(json.app.id, 'cbct-ios-fuse');
  const csv = buildFusionCsv(res);
  assert.match(csv, /surface_rms_mm,/);
});

test('CBCT-IOS Fuse enforces parameter validation and handles missing fiducials honestly', async () => {
  assert.throws(() => validateFusionOptions({ thresholdHu: 50 }), /thresholdHu/);
  assert.throws(() => validateFusionOptions({ trimFraction: 0.1 }), /trimFraction/);
  assert.throws(() => validateFusionOptions({ mode: 'invalid' }), /Invalid registration mode/);

  const phantom = await generateCbctIosFusePhantom();
  const cbctVol = await decodeNiftiVolume(phantom.cbctNiftiGzBytes);
  const iosMesh = decodeMeshBytes(phantom.iosStlBytes, phantom.iosFilename);

  assert.throws(
    () => fuseCbctAndIos(cbctVol, iosMesh, { mode: 'fiducial-only', cbctFiducials: {}, iosFiducials: {} }),
    /at least 3 paired fiducials/,
  );

  // Without fiducials in fiducial-plus-icp mode, gracefully falls back to icp-only with warning
  const autoRes = fuseCbctAndIos(cbctVol, iosMesh, {
    mode: 'fiducial-plus-icp',
    cbctFiducials: {},
    iosFiducials: {},
  });
  assert.equal(autoRes.options.effectiveMode, 'icp-only');
  assert.ok(autoRes.warnings.some((w) => /Fewer than 3 paired fiducials/.test(w)));
});
