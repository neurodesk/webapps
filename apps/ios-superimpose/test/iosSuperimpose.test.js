import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEulerRotation3,
  buildMeshObject,
  generateWearPairPhantom,
  parsePly,
  parseStl,
  transformMeshRigid,
} from "@neurodesk/dental-core";
import {
  buildIosSuperimposeCsv,
  buildIosSuperimposeReportJson,
  computeIosSuperimposition,
} from "../src/core/iosSuperimpose.js";
import { renderIosSuperimposeReport } from "../src/display.js";

function buildFlatPatch(nx, ny, width, depth, zFn) {
  const verts = [];
  const tris = [];
  for (let iy = 0; iy <= ny; iy++) {
    const y = (iy / ny - 0.5) * depth;
    for (let ix = 0; ix <= nx; ix++) {
      const x = (ix / nx - 0.5) * width;
      verts.push(x, y, zFn(x, y));
    }
  }
  const stride = nx + 1;
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      tris.push(a, b, c, a, c, d);
    }
  }
  return buildMeshObject(new Float32Array(verts), new Uint32Array(tris), { format: "patch" });
}

test("Default trimmed 3D ICP converges on wear phantom, recovers exact pose & 0.80 mm wear pit", () => {
  const pair = generateWearPairPhantom();
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: pair.t2Mesh,
  });
  assert.equal(res.registration.converged, true);
  assert.equal(res.registration.reliable, true);
  assert.ok(Math.abs(res.registration.det - 1) < 1e-5);
  assert.ok(res.registration.trimmedRmsMm < 0.01, `trimmed RMS too high: ${res.registration.trimmedRmsMm}`);
  assert.ok(res.wear.maxLossMm > 0.72 && res.wear.maxLossMm < 0.88, `unexpected maxLoss: ${res.wear.maxLossMm}`);
  assert.equal(res.wear.volumeGainMm3, 0, `expected zero false gain on wear-only phantom, got ${res.wear.volumeGainMm3}`);
  assert.ok(res.wear.volumeLossMm3 > 12 && res.wear.volumeLossMm3 < 26, `unexpected wear volume: ${res.wear.volumeLossMm3}`);

  const stl = parseStl(res.alignedStlBytes);
  assert.equal(stl.triangleCount, pair.t2Mesh.triangleCount);
  const ply = parsePly(res.deviationPlyBytes);
  assert.equal(ply.vertexCount, pair.t2Mesh.vertexCount);
  const csv = buildIosSuperimposeCsv(res);
  assert.match(csv, /volume_loss_mm3/);
});

test("Rigid-only moved scan reports zero false wear and zero warnings at default settings", () => {
  const pair = generateWearPairPhantom();
  const R = buildEulerRotation3(6, -4, 3);
  const movedOnly = transformMeshRigid(pair.t1Mesh, R, [3.5, -2.0, 1.5]);
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: movedOnly,
  });
  assert.equal(res.registration.converged, true);
  assert.ok(res.registration.trimmedRmsMm < 0.005);
  assert.equal(res.wear.volumeLossMm3, 0);
  assert.equal(res.wear.volumeGainMm3, 0);
  assert.equal(res.wear.wornAreaMm2, 0);
  assert.equal(res.warnings.length, 0);
});

test("Baseline-projected wear volume matches exact analytic square-pyramid depression volume", () => {
  // Flat baseline z = 0 on [-6, 6] x [-6, 6], with a steep 2 mm x 2 mm x 1.5 mm pyramid pit at (0, -2)
  // Exact pyramid volume = (2 * 2 * 1.5) / 3 = 2.000 mm^3 (slopes are steep ~56 deg so unprojected area would overestimate by ~80%!)
  const t1 = buildFlatPatch(24, 24, 12, 12, () => 0);
  const t2 = buildFlatPatch(24, 24, 12, 12, (x, y) => {
    const dx = Math.abs(x);
    const dy = Math.abs(y + 2);
    const m = Math.max(dx, dy);
    return m < 1.0 ? -1.5 * (1.0 - m) : 0;
  });

  // Compute exact analytical volume of the discretized piecewise-planar surface beneath z = 0:
  // sum over all triangles of A_xy * (-(z0 + z1 + z2) / 3)
  let exactVol = 0;
  for (let t = 0; t < t2.triangleCount; t++) {
    const i0 = t2.indices[t * 3] * 3;
    const i1 = t2.indices[t * 3 + 1] * 3;
    const i2 = t2.indices[t * 3 + 2] * 3;
    const axy = 0.5 * Math.abs(
      (t2.vertices[i1] - t2.vertices[i0]) * (t2.vertices[i2 + 1] - t2.vertices[i0 + 1]) -
      (t2.vertices[i1 + 1] - t2.vertices[i0 + 1]) * (t2.vertices[i2] - t2.vertices[i0]),
    );
    exactVol += axy * (-(t2.vertices[i0 + 2] + t2.vertices[i1 + 2] + t2.vertices[i2 + 2]) / 3);
  }

  const res = computeIosSuperimposition({
    t1Mesh: t1,
    t2Mesh: t2,
    settings: { referenceRegion: "anterior-half", trimFraction: 0.9, wearThresholdMm: 0.0 },
  });
  assert.equal(res.registration.converged, true);
  assert.ok(
    Math.abs(res.wear.volumeLossMm3 - exactVol) < 0.005,
    `expected exact baseline-projected volume ${exactVol.toFixed(4)} mm³, got ${res.wear.volumeLossMm3}`,
  );
  assert.ok(Math.abs(res.wear.maxLossMm - 1.5) < 0.02);
});

test("Unconverged ICP unconditionally withholds quantitative wear metrics with warning", () => {
  const pair = generateWearPairPhantom();
  // Distinct non-rigidly scaled mesh with 1 iteration cannot converge within wear tolerance
  const stretchedVerts = Float32Array.from(pair.t1Mesh.vertices, (v, i) => (i % 3 === 0 ? v * 1.15 : v));
  const stretchedMesh = buildMeshObject(stretchedVerts, new Uint32Array(pair.t1Mesh.indices), { format: "stretched" });
  const res = computeIosSuperimposition({
    t1Mesh: pair.t1Mesh,
    t2Mesh: stretchedMesh,
    settings: { maxIterations: 1 },
  });
  assert.equal(res.registration.reliable, false);
  assert.equal(res.wear.quantificationValid, false);
  assert.equal(res.wear.volumeLossMm3, null);
  assert.equal(res.wear.maxLossMm, null);
  assert.ok(res.warnings.length > 0);
});

test("Unit mismatches near 10x, 25.4x, and 1000x are refused while partial-arch scans quantify wear reliably", () => {
  const pair = generateWearPairPhantom();
  const scaleMesh = (mesh, factor) =>
    buildMeshObject(
      Float32Array.from(mesh.vertices, (v) => v * factor),
      new Uint32Array(mesh.indices),
      { format: "scaled" },
    );
  const cropMeshX = (mesh, minX, maxX) => {
    const vMap = new Int32Array(mesh.vertexCount).fill(-1);
    const vs = [];
    const ts = [];
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const tri = [mesh.indices[t], mesh.indices[t + 1], mesh.indices[t + 2]];
      if (!tri.every((i) => mesh.vertices[i * 3] >= minX && mesh.vertices[i * 3] <= maxX)) continue;
      for (const i of tri) {
        if (vMap[i] < 0) {
          vMap[i] = vs.length / 3;
          vs.push(mesh.vertices[i * 3], mesh.vertices[i * 3 + 1], mesh.vertices[i * 3 + 2]);
        }
        ts.push(vMap[i]);
      }
    }
    return buildMeshObject(new Float32Array(vs), new Uint32Array(ts), { format: "cropped" });
  };

  // mm vs cm (10x), inches (25.4x), and metres (1000x) and their inverses must refuse
  for (const factor of [0.1, 10, 1 / 25.4, 25.4, 1 / 1000, 1000]) {
    assert.throws(
      () => computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: scaleMesh(pair.t1Mesh, factor) }),
      /unit or scale mismatch.*millimetres/i,
    );
  }

  // Partial T2 scan (45% of arch extent) against full T1 must NOT be refused or withheld
  const fullRes = computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: pair.t2Mesh });
  const b = pair.t1Mesh.bounds;
  const xSpan = b.max[0] - b.min[0];
  const t2Partial = cropMeshX(fullRes.alignedT2Mesh, b.min[0], b.min[0] + xSpan * 0.45);
  const partialT2Res = computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: t2Partial });
  assert.equal(partialT2Res.registration.reliable, true);
  assert.equal(partialT2Res.wear.quantificationValid, true);
  assert.ok(partialT2Res.registration.smallerScanMatchedFractionPct >= 65);

  // Partial T1 scan (50% of arch) against full T2 must also quantify reliably via smaller-scan coverage
  const t1Half = cropMeshX(pair.t1Mesh, b.min[0], b.min[0] + xSpan * 0.5);
  const partialT1Res = computeIosSuperimposition({ t1Mesh: t1Half, t2Mesh: fullRes.alignedT2Mesh });
  assert.equal(partialT1Res.registration.reliable, true);
  assert.equal(partialT1Res.wear.quantificationValid, true);
  assert.ok(partialT1Res.registration.smallerScanMatchedFractionPct >= 65);

  // Control: non-rigidly scaled 0.65x scan still fails registration tolerance and withholds wear
  const smaller = scaleMesh(pair.t1Mesh, 0.65);
  const modRes = computeIosSuperimposition({ t1Mesh: pair.t1Mesh, t2Mesh: smaller });
  assert.equal(modRes.registration.reliable, false);
  assert.equal(modRes.wear.quantificationValid, false);
  assert.equal(modRes.wear.maxLossMm, null);
  assert.equal(modRes.wear.volumeLossMm3, null);
  assert.ok(modRes.warnings.length > 0);

  // Both scans in inches or metres (< 5 mm extent) must withhold wear everywhere (metrics, CSV, JSON, HTML report, colour map, PLY)
  const makeMockDoc = () => {
    const makeEl = (tag) => ({
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      scope: "",
      children: [],
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
    });
    const collectText = (node) =>
      [node.textContent, ...(node.children || []).map(collectText)].filter(Boolean).join(" | ");
    return { createElement: makeEl, collectText };
  };

  for (const [label, factor] of [["inches", 1 / 25.4], ["metres", 1 / 1000]]) {
    const res = computeIosSuperimposition({
      t1Mesh: scaleMesh(pair.t1Mesh, factor),
      t2Mesh: scaleMesh(pair.t2Mesh, factor),
    });
    assert.equal(res.registration.reliable, false, `${label}: expected reliable=false`);
    assert.equal(res.registration.unitRangeSuspicious, true, `${label}: expected unitRangeSuspicious=true`);
    assert.equal(res.wear.quantificationValid, false, `${label}: expected quantificationValid=false`);
    for (const key of [
      "maxLossMm",
      "maxLossUm",
      "meanWornLossUm",
      "wornAreaMm2",
      "volumeLossMm3",
      "maxGainMm",
      "maxGainUm",
      "gainAreaMm2",
      "volumeGainMm3",
      "rmsDeviationMm",
    ]) {
      assert.equal(res.wear[key], null, `${label}: expected wear.${key} to be null`);
    }
    assert.ok(
      res.warnings.some((w) => /unit/i.test(w) && /mm/i.test(w) && /withheld/i.test(w)),
      `${label}: expected warning naming units, measured size, and withholding`,
    );

    // CSV must have empty values for every wear/gain row
    const csv = buildIosSuperimposeCsv(res);
    for (const line of csv.split(/\r?\n/)) {
      if (line.startsWith("wear,") || line.startsWith("gain,")) {
        const cols = line.split(",");
        assert.equal(cols[3], "", `${label}: expected empty CSV wear/gain cell in "${line}"`);
      }
    }

    // JSON provenance report must carry null wear fields
    const reportJson = buildIosSuperimposeReportJson(res, { baseline: { name: "t1.stl" }, followup: { name: "t2.stl" } });
    assert.equal(reportJson.results.wear.quantificationValid, false);
    assert.equal(reportJson.results.wear.maxLossMm, null);
    assert.equal(reportJson.results.wear.volumeLossMm3, null);
    assert.equal(reportJson.results.wear.rmsDeviationMm, null);

    // HTML report must display Withheld and never a numeric wear loss
    const doc = makeMockDoc();
    const container = doc.createElement("div");
    container.ownerDocument = doc;
    renderIosSuperimposeReport(container, res, "t1.stl", "t2.stl");
    const rendered = doc.collectText(container);
    assert.match(rendered, /Withheld/);
    assert.match(rendered, /unit/i);
    assert.doesNotMatch(rendered, /Max loss \d/);

    // Colour map and PLY must not display or encode loss scalars
    assert.ok(Array.from(res.signedDistances).every((v) => Number.isNaN(v)), `${label}: expected NaN signedDistances`);
    assert.ok(Array.from(res.validMask).every((v) => v === 0), `${label}: expected zeroed validMask`);
    for (let i = 0; i < res.vertexColors.length; i += 3) {
      assert.deepEqual(
        [res.vertexColors[i], res.vertexColors[i + 1], res.vertexColors[i + 2]],
        [160, 168, 178],
      );
    }
    const plyText = new TextDecoder().decode(res.deviationPlyBytes);
    assert.doesNotMatch(plyText, /property float deviation_mm/);
  }

  // Control: genuine single-tooth scan (~7.5 mm extent) remains valid and quantifies wear accurately
  const toothT1 = buildFlatPatch(20, 20, 7.5, 7.5, (x, y) => 0.15 * Math.cos(x * 0.5) * Math.cos(y * 0.5));
  const toothT2 = buildFlatPatch(20, 20, 7.5, 7.5, (x, y) => {
    const base = 0.15 * Math.cos(x * 0.5) * Math.cos(y * 0.5);
    const r = Math.hypot(x, y);
    return r < 1.2 ? base - 0.5 * (1 - r / 1.2) : base;
  });
  const singleToothRes = computeIosSuperimposition({ t1Mesh: toothT1, t2Mesh: toothT2 });
  assert.equal(singleToothRes.registration.reliable, true);
  assert.equal(singleToothRes.registration.unitRangeSuspicious, false);
  assert.equal(singleToothRes.wear.quantificationValid, true);
  assert.ok(singleToothRes.wear.maxLossMm > 0.42 && singleToothRes.wear.maxLossMm < 0.58);
  assert.ok(singleToothRes.wear.volumeLossMm3 > 0.5);
});
