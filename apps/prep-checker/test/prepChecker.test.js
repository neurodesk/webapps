import test from "node:test";
import assert from "node:assert/strict";
import { buildEulerRotation3, buildMeshObject, decodeMeshBytes, generateCrownPrepPhantom, parsePly, transformMeshRigid } from "@neurodesk/dental-core";
import {
  assessPrepMeshOrientation,
  buildPrepCheckerCsv,
  computeCrownPrepAnalysis,
  computePathAxis,
} from "../src/core/prepChecker.js";

function buildCleanFrustum(taperDeg = 8.0) {
  const verts = [];
  const tris = [];
  const radialSegs = 48;
  const height = 5.5;
  const r0 = 4.8;
  const r1 = r0 - height * Math.tan((taperDeg * Math.PI) / 180);
  for (let ir = 0; ir < radialSegs; ir++) {
    const th = (ir / radialSegs) * Math.PI * 2;
    verts.push(r0 * Math.cos(th), r0 * Math.sin(th), 0);
  }
  for (let ir = 0; ir < radialSegs; ir++) {
    const th = (ir / radialSegs) * Math.PI * 2;
    verts.push(r1 * Math.cos(th), r1 * Math.sin(th), height);
  }
  for (let ir = 0; ir < radialSegs; ir++) {
    const next = (ir + 1) % radialSegs;
    const a = ir;
    const b = next;
    const c = radialSegs + next;
    const d = radialSegs + ir;
    tris.push(a, b, c, a, c, d);
  }
  const topCenter = verts.length / 3;
  verts.push(0, 0, height);
  for (let ir = 0; ir < radialSegs; ir++) tris.push(topCenter, radialSegs + ir, radialSegs + ((ir + 1) % radialSegs));
  const botCenter = verts.length / 3;
  verts.push(0, 0, 0);
  for (let ir = 0; ir < radialSegs; ir++) tris.push(botCenter, (ir + 1) % radialSegs, ir);
  return buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: "frustum" });
}

test("Path axis X and Y rotations rotate about the X and Y axes respectively (not swapped)", () => {
  const rotX10 = computePathAxis(10, 0);
  const s10 = Math.sin((10 * Math.PI) / 180);
  const c10 = Math.cos((10 * Math.PI) / 180);
  assert.ok(Math.abs(rotX10[0]) < 1e-9, `X rotation must keep x=0, got ${rotX10[0]}`);
  assert.ok(Math.abs(rotX10[1] - -s10) < 1e-9);
  assert.ok(Math.abs(rotX10[2] - c10) < 1e-9);

  const rotY10 = computePathAxis(0, 10);
  assert.ok(Math.abs(rotY10[0] - s10) < 1e-9);
  assert.ok(Math.abs(rotY10[1]) < 1e-9, `Y rotation must keep y=0, got ${rotY10[1]}`);
  assert.ok(Math.abs(rotY10[2] - c10) < 1e-9);
});

test("Open-scan downward-facing shelf (-90 deg) is detected as undercut (never discarded as closed base cap)", () => {
  // Connected open mesh (wall + downward-facing 0.5 mm² shelf at z=0) must NOT be filtered as closed cap
  const openShelf = buildMeshObject(
    new Float32Array([
      0, 0, 0,  0, 1, 0,  1, 0, 0,  // downward-facing shelf at z=0 (area = 0.5, normal = [0,0,-1])
      1, 0, 5,  0, 1, 5,            // vertical open wall extending up to z=5 so prepHeight = 5 > 0
    ]),
    new Uint32Array([
      0, 1, 2,
      2, 1, 4,
      2, 4, 3,
    ]),
    { format: "open-shelf" },
  );
  const res = computeCrownPrepAnalysis({ prepMesh: openShelf });
  assert.equal(res.metrics.hasUndercut, true);
  assert.ok(res.metrics.undercutAreaMm2 >= 0.49, `expected >= 0.50 mm² undercut on open shelf, got ${res.metrics.undercutAreaMm2}`);
  assert.ok(Math.abs(res.metrics.worstUndercutDeg - -90) < 1e-3);
});

test("Clean 16 deg frustum keeps stable TOC across full +-20 deg tilt range and supports maxillary (-Z) orientation", () => {
  const frustum = buildCleanFrustum(8.0);
  const base = computeCrownPrepAnalysis({ prepMesh: frustum });
  assert.ok(Math.abs(base.metrics.totalOcclusalConvergenceDeg - 16.0) < 0.25);

  // Combined (20, 20) deg tilt must NOT admit occlusal plateau or distort TOC out of ideal range
  const tilted2020 = computeCrownPrepAnalysis({
    prepMesh: frustum,
    settings: { pathTiltXDeg: 20, pathTiltYDeg: 20 },
  });
  assert.equal(tilted2020.metrics.tocInIdealRange, true);
  assert.ok(
    Math.abs(tilted2020.metrics.totalOcclusalConvergenceDeg - 16.0) < 2.0,
    `TOC drifted under (20, 20) tilt: ${tilted2020.metrics.totalOcclusalConvergenceDeg}`,
  );

  // Flip frustum 180 deg around X -> maxillary preparation facing -Z
  const maxillaryFrustum = transformMeshRigid(frustum, buildEulerRotation3(0, 180, 0), [0, 0, 10]);
  const maxRes = computeCrownPrepAnalysis({
    prepMesh: maxillaryFrustum,
    settings: { arch: "maxillary" },
  });
  assert.ok(
    Math.abs(maxRes.metrics.totalOcclusalConvergenceDeg - 16.0) < 0.25,
    `expected maxillary TOC ~16 deg, got ${maxRes.metrics.totalOcclusalConvergenceDeg}`,
  );
  assert.equal(maxRes.metrics.tocInIdealRange, true);
  assert.equal(maxRes.metrics.hasUndercut, false);

  // Analysing maxillary prep with wrong (mandibular) setting triggers >50% undercut orientation warning
  const wrongArch = computeCrownPrepAnalysis({
    prepMesh: maxillaryFrustum,
    settings: { arch: "mandibular" },
  });
  assert.ok(wrongArch.warnings.some((w) => /Arch orientation/i.test(w)));
});

test("Prep Checker recovers opposing-wall TOC, undercuts, and 1.50 mm clearance on bundled crown prep phantom", () => {
  const phantom = generateCrownPrepPhantom();
  const prepMesh = decodeMeshBytes(phantom.prepStlBytes, phantom.prepFilename);
  const opposingMesh = decodeMeshBytes(phantom.opposingStlBytes, phantom.opposingFilename);
  const res = computeCrownPrepAnalysis({
    prepMesh,
    opposingMesh,
    settings: { pathTiltXDeg: 0, pathTiltYDeg: 0, minClearanceMm: 1.5 },
  });

  assert.ok(
    res.metrics.totalOcclusalConvergenceDeg >= 12.0 && res.metrics.totalOcclusalConvergenceDeg <= 17.5,
    `expected TOC in 12..17.5 deg, got ${res.metrics.totalOcclusalConvergenceDeg}`,
  );
  assert.equal(res.metrics.tocInIdealRange, true);
  assert.equal(res.metrics.hasUndercut, true);
  assert.ok(res.metrics.undercutAreaMm2 > 2.0 && res.metrics.undercutAreaMm2 < 20.0, `expected localized undercut without closed base cap, got ${res.metrics.undercutAreaMm2}`);
  assert.ok(res.metrics.worstUndercutDeg < -5.0 && res.metrics.worstUndercutDeg > -20.0);
  assert.equal(res.clearance.evaluated, true);
  assert.ok(Math.abs(res.clearance.minClearanceMm - 1.5) < 0.12);

  const ply = parsePly(res.taperPlyBytes);
  assert.equal(ply.vertexCount, prepMesh.vertexCount);
  const csv = buildPrepCheckerCsv(res);
  assert.match(csv, /buccolingual_toc_deg/);
  assert.match(csv, /mesiodistal_toc_deg/);
  assert.match(csv, /total_occlusal_convergence_deg/);
  assert.match(csv, /undercut_area_mm2/);
  assert.match(csv, /min_occlusal_clearance_mm/);
});

test("assessPrepMeshOrientation accepts open preparation shells with welded degenerate slivers and flags inverted shells", () => {
  // Build an open-bottom frustum (occlusal cap + tapered side wall, uncapped bottom)
  const buildOpenShell = ({ invert = false, addDegenerateSlivers = false } = {}) => {
    const verts = [];
    const tris = [];
    const segs = 32;
    const h = 5.0;
    const r0 = 4.6;
    const r1 = 3.8;
    for (let i = 0; i < segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      verts.push(r0 * Math.cos(th), r0 * Math.sin(th), 0);
    }
    for (let i = 0; i < segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      verts.push(r1 * Math.cos(th), r1 * Math.sin(th), h);
    }
    const pushTri = (a, b, c) => {
      if (invert) tris.push(a, c, b);
      else tris.push(a, b, c);
    };
    for (let i = 0; i < segs; i++) {
      const next = (i + 1) % segs;
      pushTri(i, next, segs + next);
      pushTri(i, segs + next, segs + i);
    }
    const topIdx = verts.length / 3;
    verts.push(0, 0, h);
    for (let i = 0; i < segs; i++) {
      pushTri(topIdx, segs + i, segs + ((i + 1) % segs));
    }
    if (addDegenerateSlivers) {
      // Zero-area welded sliver triangles sharing edges with valid wall faces
      tris.push(0, 1, 0, 1, 2, 1, segs, segs + 1, segs);
    }
    return buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: "open-shell" });
  };

  const openWithSlivers = buildOpenShell({ invert: false, addDegenerateSlivers: true });
  const orientOk = assessPrepMeshOrientation(openWithSlivers);
  assert.equal(orientOk.isClosed, false);
  assert.equal(orientOk.hasConsistentWinding, true);
  assert.equal(orientOk.isOutward, true);
  assert.equal(orientOk.degenerateTriangleCount, 3);
  const resOk = computeCrownPrepAnalysis({ prepMesh: openWithSlivers });
  assert.equal(
    resOk.warnings.some((w) => /winding appears inconsistent or inverted/i.test(w)),
    false,
    "open outward-wound shell with degenerate slivers must not emit false winding warning",
  );

  // Truly inverted open shell must still warn
  const openInverted = buildOpenShell({ invert: true });
  const orientInv = assessPrepMeshOrientation(openInverted);
  assert.equal(orientInv.isClosed, false);
  assert.equal(orientInv.isOutward, false);
  const resInv = computeCrownPrepAnalysis({ prepMesh: openInverted });
  assert.equal(
    resInv.warnings.some((w) => /winding appears inconsistent or inverted/i.test(w)),
    true,
    "inverted open shell must trigger winding warning",
  );

  // Closed inverted frustum must also trigger winding warning
  const closed = buildCleanFrustum(8.0);
  const invIndices = new Uint32Array(closed.indices.length);
  for (let t = 0; t < closed.triangleCount; t++) {
    invIndices[t * 3] = closed.indices[t * 3];
    invIndices[t * 3 + 1] = closed.indices[t * 3 + 2];
    invIndices[t * 3 + 2] = closed.indices[t * 3 + 1];
  }
  const closedInverted = buildMeshObject(closed.vertices, invIndices, { format: "closed-inverted" });
  assert.equal(assessPrepMeshOrientation(closedInverted).isOutward, false);
  assert.equal(
    computeCrownPrepAnalysis({ prepMesh: closedInverted }).warnings.some((w) => /winding appears inconsistent or inverted/i.test(w)),
    true,
  );
});
