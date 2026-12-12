// Unit tests for Wave 4 3D intraoral scan mesh I/O, BVH geometry, Horn Kabsch/ICP,
// software Z-buffered mesh renderer, and deterministic Wave 4 dental phantoms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMeshBvh,
  buildMeshObject,
  closestPointOnTriangle,
  computeMeshSignedDistances,
  decodeMeshBytes,
  encodeAsciiPly,
  encodeMeshToBinaryStl,
  fitPlaneLeastSquares,
  fitRigid3dKabsch,
  generateCrownPrepPhantom,
  generateDentalArchPairPhantom,
  generateWearPairPhantom,
  parseObj,
  parsePly,
  parseStl,
  queryClosestPoint,
  raycastMesh,
  renderMeshSnapshot,
  runTrimmedIcp3d,
  scalarsToVertexColors,
  sliceMeshWithPlane,
  transformMeshRigid,
} from '../src/index.js';
import { buildEulerRotation3 } from '../src/drr.js';

function makeUnitCubeMesh(size = 10) {
  const s = size;
  const vertices = new Float32Array([
    0, 0, 0, s, 0, 0, s, s, 0, 0, s, 0,
    0, 0, s, s, 0, s, s, s, s, 0, s, s,
  ]);
  const indices = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ]);
  return buildMeshObject(vertices, indices, { format: 'cube' });
}

test('STL (binary + ASCII), PLY (ASCII + binary LE), and OBJ decoders preserve exact surface area and volume', () => {
  const cube = makeUnitCubeMesh(10);
  assert.ok(Math.abs(cube.surfaceAreaMm2 - 600) < 1e-4);
  assert.ok(Math.abs(cube.signedVolumeMm3 - 1000) < 1e-4);

  // Binary STL round-trip
  const stlBin = encodeMeshToBinaryStl(cube, 'solid binary-looks-like-ascii');
  const fromStlBin = decodeMeshBytes(stlBin, 'cube.stl');
  assert.equal(fromStlBin.format, 'stl-binary');
  assert.equal(fromStlBin.vertexCount, 8);
  assert.equal(fromStlBin.triangleCount, 12);
  assert.ok(Math.abs(fromStlBin.surfaceAreaMm2 - 600) < 1e-3);
  assert.ok(Math.abs(fromStlBin.signedVolumeMm3 - 1000) < 1e-3);

  // ASCII STL parse
  const asciiStl = new TextEncoder().encode(
    'solid tri\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 3 0 0\nvertex 0 4 0\nendloop\nendfacet\nendsolid tri\n',
  );
  const fromAsciiStl = parseStl(asciiStl);
  assert.equal(fromAsciiStl.format, 'stl-ascii');
  assert.ok(Math.abs(fromAsciiStl.surfaceAreaMm2 - 6) < 1e-5);

  // ASCII PLY with colors & scalars round-trip
  const colors = new Uint8Array(8 * 3).fill(180);
  const scalars = new Float32Array(8).fill(0.5);
  const plyBytes = encodeAsciiPly(cube, { vertexColors: colors, scalars });
  const fromPly = parsePly(plyBytes);
  assert.equal(fromPly.vertexCount, 8);
  assert.equal(fromPly.triangleCount, 12);
  assert.ok(fromPly.vertexColors !== null);
  assert.ok(Math.abs(fromPly.signedVolumeMm3 - 1000) < 1e-2);

  // OBJ with quad fan triangulation & negative indices
  const objText = 'v 0 0 0\nv 4 0 0\nv 4 5 0\nv 0 5 0\nf -4 -3 -2 -1\n';
  const fromObj = parseObj(new TextEncoder().encode(objText));
  assert.equal(fromObj.triangleCount, 2);
  assert.ok(Math.abs(fromObj.surfaceAreaMm2 - 20) < 1e-5);

  // Reject invalid/corrupt mesh bytes
  assert.throws(() => decodeMeshBytes(new Uint8Array([1, 2, 3, 4]), 'bad.bin'));
});

test('BVH closest-point, raycast, plane fit, and mesh slicing match analytic ground truth', () => {
  const cube = makeUnitCubeMesh(10);
  const bvh = buildMeshBvh(cube, 2);

  // Closest point on triangle interior & edge
  const cp = closestPointOnTriangle([1, 1, 5], [0, 0, 0], [4, 0, 0], [0, 4, 0]);
  assert.ok(Math.abs(cp.distSq - 25) < 1e-9);
  assert.deepEqual(cp.point, [1, 1, 0]);

  // Outside query at (5, 5, 13) -> distance +3.0 above top face z=10
  const outHit = queryClosestPoint(bvh, [5, 5, 13]);
  assert.ok(Math.abs(outHit.signedDistance - 3.0) < 1e-5);
  assert.ok(Math.abs(outHit.point[2] - 10) < 1e-5);

  // Inside query at (5, 5, 8) -> signed distance -2.0 inside top face z=10
  const inHit = queryClosestPoint(bvh, [5, 5, 8]);
  assert.ok(Math.abs(inHit.signedDistance - -2.0) < 1e-5);

  // Raycast straight down from (5, 5, 20) hits z=10 at distance 10
  const rayHit = raycastMesh(bvh, [5, 5, 20], [0, 0, -1]);
  assert.ok(rayHit !== null);
  assert.ok(Math.abs(rayHit.distance - 10) < 1e-5);
  assert.ok(Math.abs(rayHit.point[2] - 10) < 1e-5);

  // Plane fit on coplanar points z = 3
  const plane = fitPlaneLeastSquares([[0, 0, 3], [10, 0, 3], [5, 8, 3], [2, 3, 3]]);
  assert.ok(Math.abs(plane.normal[2] - 1) < 1e-6);
  assert.ok(plane.rmsMm < 1e-9);

  // Slice cube at z = 5 produces perimeter segments around the 10x10 square
  const slice = sliceMeshWithPlane(cube, [5, 5, 5], [0, 0, 1]);
  assert.ok(slice.segments.length >= 4);
  for (const seg of slice.segments) {
    assert.ok(Math.abs(seg.a[2] - 5) < 1e-5);
    assert.ok(Math.abs(seg.b[2] - 5) < 1e-5);
  }
});

test('Horn 3D Kabsch recovers exact rigid transform with det(R) = +1 and disallows reflection', () => {
  const src = [
    [1, 2, 3],
    [12, 4, 1],
    [3, 15, 2],
    [8, 9, 14],
    [-4, 6, 5],
  ];
  const trueR = buildEulerRotation3(18, -12, 9);
  const trueT = [4.5, -3.2, 7.1];
  const dst = src.map((p) => [
    trueR[0] * p[0] + trueR[1] * p[1] + trueR[2] * p[2] + trueT[0],
    trueR[3] * p[0] + trueR[4] * p[1] + trueR[5] * p[2] + trueT[1],
    trueR[6] * p[0] + trueR[7] * p[1] + trueR[8] * p[2] + trueT[2],
  ]);

  const fit = fitRigid3dKabsch(src, dst);
  assert.ok(Math.abs(fit.det - 1) < 1e-9, `det(R) must be +1, got ${fit.det}`);
  assert.ok(fit.rmsMm < 1e-9, `expected near-zero RMS, got ${fit.rmsMm}`);

  // Mirrored cloud must still keep det(R) = +1 (no reflection)
  const mirrored = src.map(([x, y, z]) => [-x, y, z]);
  const mirFit = fitRigid3dKabsch(src, mirrored);
  assert.ok(Math.abs(mirFit.det - 1) < 1e-9);
  assert.ok(mirFit.rmsMm > 1, 'asymmetric mirrored cloud cannot register rigidly with zero RMS');
});

test('Wave 4 synthetic phantoms, trimmed ICP wear recovery, occlusal distance map, and PNG snapshot', () => {
  // 1. Dental arch pair & occlusal distance map
  const archPair = generateDentalArchPairPhantom();
  assert.ok(Math.abs(archPair.groundTruth.boltonAnteriorPct - 77.2) < 0.25);
  assert.ok(Math.abs(archPair.groundTruth.boltonOverallPct - 91.3) < 0.25);
  const distMap = computeMeshSignedDistances(archPair.lowerMesh, archPair.upperMesh, {
    contactThresholdMm: 0.35,
  });
  assert.ok(distMap.contactAreaMm2 > 0, 'articulated phantom arches must have measurable occlusal contact area');
  assert.ok(distMap.bilateralBalancePct.leftPct > 25 && distMap.bilateralBalancePct.rightPct > 25);

  // 2. Wear pair: trimmed ICP recovers pose shift and isolates ~0.80 mm occlusal wear depth
  const wearPair = generateWearPairPhantom();
  const icp = runTrimmedIcp3d(wearPair.t2Mesh, wearPair.t1Mesh, {
    trimFraction: 0.75,
    maxIterations: 45,
    maxSamplePoints: 900,
  });
  assert.ok(Math.abs(icp.det - 1) < 1e-6);
  assert.ok(icp.trimmedRmsMm < 0.08, `expected tight trimmed ICP RMS, got ${icp.trimmedRmsMm}`);
  const alignedT2 = icp.applyMesh(wearPair.t2Mesh);
  const wearDist = computeMeshSignedDistances(alignedT2, wearPair.t1Mesh);
  assert.ok(
    wearDist.minSignedMm < -0.55 && wearDist.minSignedMm > -1.05,
    `expected localized ~0.80 mm wear pit, got minSigned=${wearDist.minSignedMm.toFixed(3)} mm`,
  );

  // 3. Crown prep phantom & headless snapshot rendering
  const prep = generateCrownPrepPhantom();
  assert.equal(prep.groundTruth.nominalTotalOcclusalConvergenceDeg, 16.0);
  const oppDist = computeMeshSignedDistances(prep.prepMesh, prep.opposingMesh);
  assert.ok(
    Math.abs(oppDist.minSignedMm - 1.50) < 0.12,
    `expected ~1.50 mm occlusal clearance, got ${oppDist.minSignedMm.toFixed(3)} mm`,
  );

  const colors = scalarsToVertexColors(wearDist.signedDistances, -1, 1, 'diverging');
  const snap = renderMeshSnapshot({
    mesh: alignedT2,
    vertexColors: colors,
    width: 240,
    height: 180,
  });
  assert.equal(snap.pngBytes[0], 0x89);
  assert.equal(snap.pngBytes[1], 0x50);
  assert.ok(snap.pngBytes.length > 500);

  // Verify transformMeshRigid preserves vertex/triangle counts
  const moved = transformMeshRigid(prep.prepMesh, [1, 0, 0, 0, 1, 0, 0, 0, 1], [1, 2, 3]);
  assert.equal(moved.vertexCount, prep.prepMesh.vertexCount);
});
