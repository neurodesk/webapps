// Unit tests for Wave 4 3D intraoral scan mesh I/O, BVH geometry, Horn Kabsch/ICP,
// software Z-buffered mesh renderer, and deterministic Wave 4 dental phantoms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMeshBvh,
  buildMeshObject,
  checkMeshOrientation,
  clipPolygonByHalfSpace,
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
  integrateLinearFieldOnPolygon,
  parseObj,
  parsePly,
  parseStl,
  queryClosestPoint,
  raycastMesh,
  renderMeshRgba,
  renderMeshSnapshot,
  rotationMatrixToEulerDeg,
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

test('STL (binary + padded + ASCII), PLY (ASCII + binary + hardened validation), and OBJ decoders', () => {
  const cube = makeUnitCubeMesh(10);
  assert.ok(Math.abs(cube.surfaceAreaMm2 - 600) < 1e-4);
  assert.ok(Math.abs(cube.signedVolumeMm3 - 1000) < 1e-4);

  const orient = checkMeshOrientation(cube);
  assert.equal(orient.isClosed, true);
  assert.equal(orient.hasConsistentWinding, true);
  assert.equal(orient.isOutwardClosed, true);

  // Binary STL round-trip + padded binary STL
  const stlBin = encodeMeshToBinaryStl(cube, 'solid binary-looks-like-ascii');
  const fromStlBin = decodeMeshBytes(stlBin, 'cube.stl');
  assert.equal(fromStlBin.format, 'stl-binary');
  assert.equal(fromStlBin.vertexCount, 8);
  assert.equal(fromStlBin.triangleCount, 12);
  assert.ok(Math.abs(fromStlBin.surfaceAreaMm2 - 600) < 1e-3);
  assert.ok(Math.abs(fromStlBin.signedVolumeMm3 - 1000) < 1e-3);

  const paddedBin = new Uint8Array(stlBin.length + 16);
  paddedBin.set(stlBin, 0);
  const fromPadded = parseStl(paddedBin);
  assert.equal(fromPadded.format, 'stl-binary');
  assert.equal(fromPadded.triangleCount, 12);

  // ASCII STL including trailing-dot & scientific floats (1., 1.e1)
  const asciiStl = new TextEncoder().encode(
    'solid tri\nfacet normal 0 0 1\nouter loop\nvertex 0. 0. 0.\nvertex 3. 0. 0.\nvertex 0. 4.e0 0.\nendloop\nendfacet\nendsolid tri\n',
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

  // Security / robustness: PLY must reject Infinity, truncated faces, float indices, and non-numeric counts
  const badPlyInfinity = new TextEncoder().encode(
    'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\nInfinity 0 1 2\n',
  );
  assert.throws(() => parsePly(badPlyInfinity));

  const badPlyTruncated = new TextEncoder().encode(
    'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1\n',
  );
  assert.throws(() => parsePly(badPlyTruncated));

  const badPlyFloatIdx = new TextEncoder().encode(
    'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1.9 2\n',
  );
  assert.throws(() => parsePly(badPlyFloatIdx));

  const badPlyNaNCount = new TextEncoder().encode(
    'ply\nformat ascii 1.0\nelement vertex NaN\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n',
  );
  assert.throws(() => parsePly(badPlyNaNCount));

  // OBJ with tabs, quad fan triangulation, & negative indices
  const objText = 'v\t0\t0\t0\nv\t4\t0\t0\nv\t4\t5\t0\nv\t0\t5\t0\nf\t-4\t-3\t-2\t-1\n';
  const fromObj = parseObj(new TextEncoder().encode(objText));
  assert.equal(fromObj.triangleCount, 2);
  assert.ok(Math.abs(fromObj.surfaceAreaMm2 - 20) < 1e-5);

  assert.throws(() => decodeMeshBytes(new Uint8Array([1, 2, 3, 4]), 'bad.bin'));
});

test('BVH closest-point, boundary flagging, raycast barycentrics, plane fit, and mesh slicing', () => {
  const cube = makeUnitCubeMesh(10);
  const bvh = buildMeshBvh(cube, 2);

  const cp = closestPointOnTriangle([1, 1, 5], [0, 0, 0], [4, 0, 0], [0, 4, 0]);
  assert.ok(Math.abs(cp.distSq - 25) < 1e-9);
  assert.deepEqual(cp.point, [1, 1, 0]);
  assert.equal(cp.feature, 'face');

  const outHit = queryClosestPoint(bvh, [5, 5, 13]);
  assert.ok(Math.abs(outHit.signedDistance - 3.0) < 1e-5);
  assert.equal(outHit.isBoundary, false);

  const inHit = queryClosestPoint(bvh, [5, 5, 8]);
  assert.ok(Math.abs(inHit.signedDistance - -2.0) < 1e-5);

  const rayHit = raycastMesh(bvh, [5, 5, 20], [0, 0, -1]);
  assert.ok(rayHit !== null);
  assert.ok(Math.abs(rayHit.distance - 10) < 1e-5);
  assert.ok(Array.isArray(rayHit.bary) && rayHit.bary.length === 3);
  assert.ok(Math.abs(rayHit.bary[0] + rayHit.bary[1] + rayHit.bary[2] - 1) < 1e-5);

  const plane = fitPlaneLeastSquares([[0, 0, 3], [10, 0, 3], [5, 8, 3], [2, 3, 3]]);
  assert.ok(Math.abs(plane.normal[2] - 1) < 1e-6);
  assert.ok(plane.rmsMm < 1e-9);

  const slice = sliceMeshWithPlane(cube, [5, 5, 5], [0, 0, 1]);
  assert.ok(slice.segments.length >= 4);
  for (const seg of slice.segments) {
    assert.ok(Math.abs(seg.a[2] - 5) < 1e-5);
    assert.ok(Math.abs(seg.b[2] - 5) < 1e-5);
  }
});

test('Open-mesh boundary rejection and exact sub-triangle clipping eliminate false penetration/contact', () => {
  // Disjoint open triangles: target at z=0 (+Z), source at [50,50,-20] must report ZERO contact & penetration
  const targetTri = buildMeshObject(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Uint32Array([0, 1, 2]));
  const sourceFar = buildMeshObject(new Float32Array([50, 50, -20, 51, 50, -20, 50, 51, -20]), new Uint32Array([0, 1, 2]));
  const disjoint = computeMeshSignedDistances(sourceFar, targetTri);
  assert.equal(disjoint.matchedVertexCount, 0);
  assert.equal(disjoint.contactAreaMm2, 0);
  assert.equal(disjoint.penetrationAreaMm2, 0);

  // Exact sub-triangle clipping: triangle with vertex distances [-1, +1, +1] has exact 1/4 area penetrating
  // and (1.25 / 2)^2 = 25/64 area at d <= 0.25
  const tri = [
    { p: [0, 0, 0], d: -1 },
    { p: [2, 0, 0], d: 1 },
    { p: [0, 2, 0], d: 1 },
  ];
  const fullArea = integrateLinearFieldOnPolygon(tri).area;
  assert.ok(Math.abs(fullArea - 2.0) < 1e-9);
  const penArea = integrateLinearFieldOnPolygon(clipPolygonByHalfSpace(tri, (v) => v.d)).area;
  assert.ok(Math.abs(penArea - 0.5) < 1e-9, `expected exact 0.50 penetration area, got ${penArea}`);
  const contactArea = integrateLinearFieldOnPolygon(clipPolygonByHalfSpace(tri, (v) => v.d - 0.25)).area;
  assert.ok(Math.abs(contactArea - 2.0 * (1.25 / 2) ** 2) < 1e-9);

  // Asymmetric RAS coordinate test: contact on right (+X) only must report 100% right / 0% left
  const largeTarget = buildMeshObject(
    new Float32Array([-20, -20, 0, 20, -20, 0, 20, 20, 0, -20, 20, 0]),
    new Uint32Array([0, 1, 2, 0, 2, 3]),
  );
  const rightOnlySource = buildMeshObject(
    new Float32Array([5, 0, 0.1, 10, 0, 0.1, 5, 5, 0.1]),
    new Uint32Array([0, 1, 2]),
  );
  const asym = computeMeshSignedDistances(rightOnlySource, largeTarget, { midlineX: 0, maxDistanceMm: 2.0 });
  assert.equal(asym.bilateralBalancePct.rightPct, 100);
  assert.equal(asym.bilateralBalancePct.leftPct, 0);
  assert.ok(Math.abs(asym.rightContactAreaMm2 - 12.5) < 1e-5);
});

test('Horn 3D Kabsch, Euler round-trip, and point-to-plane trimmed ICP converge tightly with det(R) = +1', () => {
  const src = [
    [1, 2, 3],
    [12, 4, 1],
    [3, 15, 2],
    [8, 9, 14],
    [-4, 6, 5],
  ];
  const trueR = buildEulerRotation3(6, -4, 3);
  const euler = rotationMatrixToEulerDeg(trueR);
  assert.ok(Math.abs(euler.yawDeg - 6) < 1e-9);
  assert.ok(Math.abs(euler.pitchDeg - -4) < 1e-9);
  assert.ok(Math.abs(euler.rollDeg - 3) < 1e-9);

  const trueT = [4.5, -3.2, 7.1];
  const dst = src.map((p) => [
    trueR[0] * p[0] + trueR[1] * p[1] + trueR[2] * p[2] + trueT[0],
    trueR[3] * p[0] + trueR[4] * p[1] + trueR[5] * p[2] + trueT[1],
    trueR[6] * p[0] + trueR[7] * p[1] + trueR[8] * p[2] + trueT[2],
  ]);

  const fit = fitRigid3dKabsch(src, dst);
  assert.ok(Math.abs(fit.det - 1) < 1e-9, `det(R) must be +1, got ${fit.det}`);
  assert.ok(fit.rmsMm < 1e-9, `expected near-zero RMS, got ${fit.rmsMm}`);

  const mirrored = src.map(([x, y, z]) => [-x, y, z]);
  const mirFit = fitRigid3dKabsch(src, mirrored);
  assert.ok(Math.abs(mirFit.det - 1) < 1e-9);
  assert.ok(mirFit.rmsMm > 1);

  // Rigid-only zero-wear regression: ICP must converge cleanly with near-zero residual
  const wearPair = generateWearPairPhantom();
  const movedOnly = transformMeshRigid(wearPair.t1Mesh, trueR, [3.5, -2.0, 1.5]);
  const icpRigid = runTrimmedIcp3d(movedOnly, wearPair.t1Mesh, { trimFraction: 0.75, maxIterations: 80 });
  assert.equal(icpRigid.converged, true);
  assert.ok(Math.abs(icpRigid.det - 1) < 1e-6);
  assert.ok(icpRigid.trimmedRmsMm < 1e-3, `rigid-only ICP residual too large: ${icpRigid.trimmedRmsMm}`);
  assert.ok(icpRigid.fullRmsMm < 1e-3, `rigid-only full RMS too large: ${icpRigid.fullRmsMm}`);

  // Small 4-vertex tetrahedron mesh must run ICP cleanly without crashing on keepCount > vertexCount
  const tet = buildMeshObject(
    new Float32Array([0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5]),
    new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
    { format: 'tet' },
  );
  const tetMoved = transformMeshRigid(tet, buildEulerRotation3(5, -3, 2), [0.5, -0.4, 0.3]);
  const tetIcp = runTrimmedIcp3d(tetMoved, tet, { trimFraction: 0.75, maxIterations: 40 });
  assert.ok(Math.abs(tetIcp.det - 1) < 1e-6);
  assert.ok(tetIcp.trimmedRmsMm < 0.05);
});

test('Wave 4 synthetic phantoms, RAS orientation, occlusal map, wear ICP, and order-independent RGBA/PNG render', () => {
  // 1. Dental arch pair: RAS (+X = right FDI 46/16), consistent winding, clean non-penetrating contacts
  const archPair = generateDentalArchPairPhantom();
  assert.ok(archPair.landmarks.lower['46'].cusp[0] > 0, 'FDI 46 (patient right) must be at +X');
  assert.ok(archPair.landmarks.lower['36'].cusp[0] < 0, 'FDI 36 (patient left) must be at -X');
  assert.equal(checkMeshOrientation(archPair.upperMesh).hasConsistentWinding, true);
  assert.equal(checkMeshOrientation(archPair.lowerMesh).hasConsistentWinding, true);
  assert.ok(Math.abs(archPair.groundTruth.boltonAnteriorPct - 77.23) < 0.1);
  assert.ok(Math.abs(archPair.groundTruth.boltonOverallPct - 91.30) < 0.1);

  const distMap = computeMeshSignedDistances(archPair.lowerMesh, archPair.upperMesh, {
    contactThresholdMm: 0.25,
    maxDistanceMm: 2.0,
  });
  assert.ok(distMap.minSignedMm > 0, `bundled occlusion phantom must not interpenetrate, got ${distMap.minSignedMm}`);
  assert.equal(distMap.penetrationAreaMm2, 0);
  assert.ok(distMap.contactAreaMm2 > 1.0);
  assert.ok(distMap.bilateralBalancePct.leftPct > 40 && distMap.bilateralBalancePct.rightPct > 40);

  // 2. Wear pair: ICP converges cleanly and recovers ~0.80 mm pit
  const wearPair = generateWearPairPhantom();
  const icp = runTrimmedIcp3d(wearPair.t2Mesh, wearPair.t1Mesh, {
    trimFraction: 0.75,
    maxIterations: 80,
    maxSamplePoints: 1000,
  });
  assert.equal(icp.converged, true);
  assert.ok(Math.abs(icp.det - 1) < 1e-6);
  assert.ok(icp.trimmedRmsMm < 0.01, `expected converged trimmed ICP RMS < 0.01 mm, got ${icp.trimmedRmsMm}`);
  const alignedT2 = icp.applyMesh(wearPair.t2Mesh);
  const wearDist = computeMeshSignedDistances(alignedT2, wearPair.t1Mesh, { maxDistanceMm: 2.0 });
  assert.ok(
    wearDist.minSignedMm < -0.65 && wearDist.minSignedMm > -0.95,
    `expected localized ~0.80 mm wear pit, got minSigned=${wearDist.minSignedMm?.toFixed(3)} mm`,
  );

  // 3. Crown prep phantom & RGBA / PNG snapshot rendering
  const prep = generateCrownPrepPhantom();
  assert.equal(prep.groundTruth.nominalTotalOcclusalConvergenceDeg, 16.0);
  const oppDist = computeMeshSignedDistances(prep.prepMesh, prep.opposingMesh, { maxDistanceMm: 5.0 });
  assert.ok(
    Math.abs(oppDist.minSignedMm - 1.50) < 0.12,
    `expected ~1.50 mm occlusal clearance, got ${oppDist.minSignedMm?.toFixed(3)} mm`,
  );

  const colors = scalarsToVertexColors(wearDist.signedDistances, -1, 1, 'diverging');
  const rgbaFrame = renderMeshRgba({
    mesh: alignedT2,
    secondaryMesh: wearPair.t1Mesh,
    vertexColors: colors,
    width: 160,
    height: 120,
  });
  assert.equal(rgbaFrame.rgba.length, 160 * 120 * 4);
  const snap = renderMeshSnapshot({
    mesh: alignedT2,
    vertexColors: colors,
    width: 240,
    height: 180,
  });
  assert.equal(snap.pngBytes[0], 0x89);
  assert.equal(snap.pngBytes[1], 0x50);
  assert.ok(snap.pngBytes.length > 500);
});
