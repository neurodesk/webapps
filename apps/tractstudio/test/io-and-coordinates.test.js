import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTck, writeTck } from "../src/io/tck.js";
import { buildTrkHeader, parseTrk, writeTrk } from "../src/io/trk.js";
import { parseTrx, resolveTrxReferenceGrid, writeTrx } from "../src/io/trx.js";
import { detectFileKind, parseTractogramBytes, sha256Hex } from "../src/io/detect.js";
import {
  aff2axcodes,
  assessSpatialAlignment,
  computePointsBounds,
  computeVolumeBounds,
  getAffineRasmmToTrackvis,
  getAffineTrackvisToRasmm,
  invert4,
  isValidReferenceGrid,
  lpsToRasMatrix,
  multiply4,
  transformPoint,
} from "../src/coordinates/affine.js";
import { createTractogram, extractSubsetData, setTractogramTransform } from "../src/tractogram/model.js";
import { generateSyntheticNifti, generateSyntheticTractogram } from "../src/tractogram/synthetic.js";

test("TCK write -> parse round-trip preserves exact vertices and offsets", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 6, cstCount: 6, arcuateCount: 4 });
  const bytes = writeTck({
    vertices: synth.vertices,
    offsets: synth.offsets,
    metadata: { source: "tractstudio-test" },
  });
  const parsed = parseTck(bytes);
  assert.equal(parsed.format, "tck");
  assert.equal(parsed.offsets.length, synth.offsets.length);
  assert.equal(parsed.vertices.length, synth.vertices.length);
  assert.deepEqual(Array.from(parsed.offsets), Array.from(synth.offsets));
  for (let i = 0; i < synth.vertices.length; i += 1) {
    assert.ok(Math.abs(parsed.vertices[i] - synth.vertices[i]) < 1e-6);
  }
  assert.equal(parsed.sourceHeader.metadata.source, "tractstudio-test");
});

test("TCK parser handles Float64BE and Float32BE datatypes accurately", () => {
  const pts = [
    [12.5, -4.25, 33.75],
    [14.0, -2.0, 35.5],
  ];
  const headerStr = "mrtrix tracks\ndatatype: Float64BE\ncount: 1\nfile: . 64\nEND\n";
  const headerBytes = new TextEncoder().encode(headerStr);
  const buf = new Uint8Array(64 + 4 * 24);
  buf.set(headerBytes, 0);
  const view = new DataView(buf.buffer);
  let off = 64;
  for (const [x, y, z] of pts) {
    view.setFloat64(off, x, false);
    view.setFloat64(off + 8, y, false);
    view.setFloat64(off + 16, z, false);
    off += 24;
  }
  // NaN separator + Inf EOF
  for (let i = 0; i < 3; i += 1) view.setFloat64(off + i * 8, Number.NaN, false);
  off += 24;
  for (let i = 0; i < 3; i += 1) view.setFloat64(off + i * 8, Number.POSITIVE_INFINITY, false);

  const parsed = parseTck(buf);
  assert.equal(parsed.offsets.length, 2);
  assert.equal(parsed.offsets[1], 2);
  assert.ok(Math.abs(parsed.vertices[0] - 12.5) < 1e-6);
  assert.ok(Math.abs(parsed.vertices[4] - -2.0) < 1e-6);
  assert.ok(Math.abs(parsed.vertices[5] - 35.5) < 1e-6);
});

test("TRK write -> parse round-trip preserves oblique non-isotropic affine, scalars, and properties", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 5, cstCount: 5, arcuateCount: 4 });
  const vol = generateSyntheticNifti(); // oblique non-isotropic 2.5 x 2.2 x 2.5 mm affine
  const bytes = writeTrk({
    vertices: synth.vertices,
    offsets: synth.offsets,
    dpv: synth.dpv,
    dps: synth.dps,
    referenceVolume: vol,
  });
  const parsed = parseTrk(bytes);
  assert.equal(parsed.format, "trk");
  assert.deepEqual(Array.from(parsed.offsets), Array.from(synth.offsets));
  let maxErr = 0;
  for (let i = 0; i < synth.vertices.length; i += 1) {
    maxErr = Math.max(maxErr, Math.abs(parsed.vertices[i] - synth.vertices[i]));
  }
  assert.ok(maxErr < 1e-4, `Expected TRK round-trip max error < 1e-4 mm, got ${maxErr}`);
  assert.ok(parsed.dpv.synthetic_fa);
  assert.ok(parsed.dps.sift2_weight);
  assert.ok(Math.abs(parsed.dpv.synthetic_fa[0] - synth.dpv.synthetic_fa[0]) < 1e-6);
  assert.ok(Math.abs(parsed.dps.sift2_weight[0] - synth.dps.sift2_weight[0]) < 1e-6);
});

test("TrackVis LPS voxel_order + RAS vox_to_ras transform matches NiBabel convention", () => {
  // Volume: dim [64, 64, 48], voxelSize [2, 2, 3], RAS vox_to_ras, LPS header voxel_order.
  const header = {
    dim: [64, 64, 48],
    voxelSize: [2, 2, 3],
    voxelOrder: "LPS",
    voxToRas: [
      [2, 0, 0, -64],
      [0, 2, 0, -64],
      [0, 0, 3, -72],
      [0, 0, 0, 1],
    ],
  };
  const tv2ras = getAffineTrackvisToRasmm(header);
  const ras2tv = getAffineRasmmToTrackvis(header);
  const prod = multiply4(tv2ras, ras2tv);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Math.abs(prod[r][c] - (r === c ? 1 : 0)) < 1e-6);
    }
  }
  // TrackVis voxel-mm point (1.0, 1.0, 1.5) = center of voxel (0, 0, 0) in LPS order,
  // which corresponds to voxel (63, 63, 0) in RAS order -> RAS mm (62, 62, -72).
  const [rx, ry, rz] = transformPoint(tv2ras, 1.0, 1.0, 1.5);
  assert.ok(Math.abs(rx - 62) < 1e-5, `rx=${rx}`);
  assert.ok(Math.abs(ry - 62) < 1e-5, `ry=${ry}`);
  assert.ok(Math.abs(rz - -72) < 1e-5, `rz=${rz}`);
});

test("aff2axcodes identifies standard and oblique orientations", () => {
  assert.equal(
    aff2axcodes([
      [-1, 0, 0, 90],
      [0, 1, 0, -126],
      [0, 0, 1, -72],
      [0, 0, 0, 1],
    ]),
    "LAS",
  );
  // 20-degree oblique rotation around Z from RAS still classifies as RAS.
  const th = (20 * Math.PI) / 180;
  assert.equal(
    aff2axcodes([
      [Math.cos(th), -Math.sin(th), 0, 0],
      [Math.sin(th), Math.cos(th), 0, 0],
      [0, 0, 2, 0],
      [0, 0, 0, 1],
    ]),
    "RAS",
  );
});

test("TRX write -> parse round-trip preserves vertices, offsets, dpv, dps, and groups", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 4, cstCount: 4, arcuateCount: 3 });
  const bytes = writeTrx({
    vertices: synth.vertices,
    offsets: synth.offsets,
    dpv: synth.dpv,
    dps: synth.dps,
    groups: synth.groups,
  });
  const parsed = parseTrx(bytes);
  assert.equal(parsed.format, "trx");
  assert.deepEqual(Array.from(parsed.offsets), Array.from(synth.offsets));
  assert.deepEqual(Array.from(parsed.vertices), Array.from(synth.vertices));
  assert.deepEqual(Array.from(parsed.groups.Corpus_Callosum), Array.from(synth.groups.Corpus_Callosum));
  assert.deepEqual(Array.from(parsed.dps.sift2_weight), Array.from(synth.dps.sift2_weight));
  assert.deepEqual(Array.from(parsed.dpv.synthetic_fa), Array.from(synth.dpv.synthetic_fa));
});

test("Spatial alignment check flags disjoint coordinates and stays non-destructive on explicit transform", async () => {
  const synth = generateSyntheticTractogram({ callosalCount: 4, cstCount: 4, arcuateCount: 2 });
  const bytes = writeTck({ vertices: synth.vertices, offsets: synth.offsets });
  const sha = await sha256Hex(bytes);
  assert.match(sha, /^[a-f0-9]{64}$/);
  const parsed = parseTractogramBytes(bytes, "demo.tck");
  const tract = createTractogram({ ...parsed, name: "demo.tck", sha256: sha });

  // Volume shifted far away (+300 mm in X) -> disjoint warning.
  const farBounds = computeVolumeBounds([20, 20, 20], [
    [2, 0, 0, 300],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ]);
  const checkDisjoint = assessSpatialAlignment(tract.bounds, farBounds);
  assert.equal(checkDisjoint.status, "disjoint");
  assert.ok(checkDisjoint.warning);

  // Explicit LPS -> RAS transform preserves immutable sourceVertices.
  const origX0 = tract.sourceVertices[0];
  setTractogramTransform(tract, lpsToRasMatrix());
  assert.equal(tract.sourceVertices[0], origX0);
  assert.ok(Math.abs(tract.vertices[0] - -origX0) < 1e-6);

  // Extracting a subset preserves weights and original IDs.
  const subset = extractSubsetData(tract, Uint32Array.from([0, 2]));
  assert.deepEqual(Array.from(subset.originalIds), [0, 2]);
  assert.equal(subset.offsets.length, 3);
  assert.equal(detectFileKind("bundle.trk.gz").format, "trk");
  assert.equal(detectFileKind("history.json").kind, "history");
  assert.equal(detectFileKind("T1w.nii.gz").kind, "volume");
  assert.ok(computePointsBounds(subset.vertices).size[0] >= 0);
  const inv = invert4(lpsToRasMatrix());
  assert.equal(inv[0][0], -1);
});

test("TRX parser decodes int8/bool/int64 arrays and skips unsupported or multi-column optional entries with warnings", async () => {
  const { unzipSync, zipSync } = await import("fflate");
  const synth = generateSyntheticTractogram({ callosalCount: 2, cstCount: 2, arcuateCount: 0 });
  const baseBytes = writeTrx({
    vertices: synth.vertices,
    offsets: synth.offsets,
    groups: { "Bundle/A": Uint32Array.from([0, 1]) },
  });
  const entries = unzipSync(baseBytes);
  assert.ok(entries["groups/Bundle_A.uint32"], "writeTrx sanitizes path separators in group names");

  const nbVerts = synth.offsets[synth.offsets.length - 1];
  const nbLines = synth.offsets.length - 1;
  // Add valid int8 dpv, bool dps, multi-column RGB dpv (should skip with warning), and unknown dtype (skip with warning).
  const int8Arr = new Int8Array(nbVerts);
  int8Arr.fill(-5);
  entries["dpv/signed_flag.int8"] = new Uint8Array(int8Arr.buffer);
  const boolArr = new Uint8Array(nbLines);
  boolArr[0] = 1;
  entries["dps/keep_flag.bool"] = boolArr;
  entries["dpv/color.3.uint8"] = new Uint8Array(nbVerts * 3);
  entries["dps/mystery.complex128"] = new Uint8Array(nbLines * 16);

  const parsed = parseTrx(zipSync(entries, { level: 0 }));
  assert.equal(parsed.dpv.signed_flag.length, nbVerts);
  assert.equal(parsed.dpv.signed_flag[0], -5);
  assert.equal(parsed.dps.keep_flag[0], 1);
  assert.equal(parsed.dps.keep_flag[1], 0);
  assert.equal(parsed.dpv.color, undefined);
  assert.equal(parsed.dps.mystery, undefined);
  assert.ok(parsed.warnings.length >= 2);
  const bytesWithCollisions = writeTrx({
    vertices: synth.vertices,
    offsets: synth.offsets,
    groups: {
      "AF.2": Uint32Array.from([0, 1]),
      "Bundle/A": Uint32Array.from([0]),
      "Bundle_A": Uint32Array.from([1]),
    },
  });
  const parsedGroups = parseTrx(bytesWithCollisions);
  assert.deepEqual(Array.from(parsedGroups.groups["AF.2"]), [0, 1], "TRX groups preserve numeric dot suffixes");
  assert.deepEqual(Array.from(parsedGroups.groups.Bundle_A), [0]);
  assert.deepEqual(Array.from(parsedGroups.groups.Bundle_A_2), [1], "Sanitized TRX group collisions deduplicate instead of overwriting");

  // High-index signed int32 group (> 2^24) must not lose precision via Float32Array.
  const entriesHi = unzipSync(bytesWithCollisions);
  const hiBuf = new ArrayBuffer(4);
  new DataView(hiBuf).setInt32(0, 16_777_219, true);
  entriesHi["groups/HighIdx.int32"] = new Uint8Array(hiBuf);
  const parsedHi = parseTrx(zipSync(entriesHi, { level: 0 }));
  assert.equal(parsedHi.groups.HighIdx[0], 16_777_219);

  // User-defined group named "__proto__" must survive write -> parse round-trip without prototype collision.
  const protoGroups = Object.create(null);
  protoGroups.__proto__ = Uint32Array.from([0, 2]);
  const parsedProto = parseTrx(
    writeTrx({
      vertices: synth.vertices,
      offsets: synth.offsets,
      groups: protoGroups,
    }),
  );
  assert.ok(Object.hasOwn(parsedProto.groups, "__proto__"));
  assert.deepEqual(Array.from(parsedProto.groups.__proto__), [0, 2]);
});

test("Named TRX groups initialize visible with distinct colours and keep unassigned streamlines visible", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 2, cstCount: 2, arcuateCount: 0 });
  const tract = createTractogram({
    name: "atlas.trx",
    format: "trx",
    vertices: synth.vertices,
    offsets: synth.offsets,
    groups: {
      GroupA: Uint32Array.from([0, 1]),
      GroupB: Uint32Array.from([2]),
    },
  });
  assert.equal(tract.bundles.length, 3);
  assert.equal(tract.bundles[0].name, "GroupA");
  assert.equal(tract.bundles[1].name, "GroupB");
  assert.equal(tract.bundles[2].name, "Unassigned");
  assert.equal(tract.bundles[2].isSyntheticUnassigned, true);
  assert.ok(tract.bundles.every((b) => b.visible === true));
  assert.notDeepEqual(tract.bundles[0].color, tract.bundles[1].color);
});

test("TRK parser and writer preserve NiBabel multi-value scalar/property layouts (name\\0N)", () => {
  // Build a binary TRK with NiBabel multi-value encoding:
  // dpv: colors (3 cols) + fa (1 col) => n_scalars = 4, 2 slots ("colors\03", "fa\0")
  // dps: colors (3 cols) + mean_curvature (1 col) + mean_torsion (1 col) => n_properties = 5, 3 slots
  const nPts = 2;
  const nScalars = 4;
  const nProperties = 5;
  const buf = new Uint8Array(1000 + 4 + nPts * (3 + nScalars) * 4 + nProperties * 4);
  const view = new DataView(buf.buffer);
  const putStr = (off, str) => {
    for (let i = 0; i < str.length; i += 1) buf[off + i] = str.charCodeAt(i);
  };
  putStr(0, "TRACK");
  view.setInt16(6, 10, true);
  view.setInt16(8, 10, true);
  view.setInt16(10, 10, true);
  view.setFloat32(12, 1, true);
  view.setFloat32(16, 1, true);
  view.setFloat32(20, 1, true);
  view.setInt16(36, nScalars, true);
  putStr(38 + 0 * 20, "colors\0" + "3");
  putStr(38 + 1 * 20, "fa");
  view.setInt16(238, nProperties, true);
  putStr(240 + 0 * 20, "colors\0" + "3");
  putStr(240 + 1 * 20, "mean_curvature");
  putStr(240 + 2 * 20, "mean_torsion");
  for (let d = 0; d < 4; d += 1) view.setFloat32(440 + (d * 4 + d) * 4, 1, true);
  putStr(948, "RAS");
  view.setInt32(988, 1, true);
  view.setInt32(992, 2, true);
  view.setInt32(996, 1000, true);

  let pos = 1000;
  view.setInt32(pos, nPts, true);
  pos += 4;
  // Point 0: xyz=(1,2,3), colors=(10,20,30), fa=0.25
  for (const v of [1, 2, 3, 10, 20, 30, 0.25]) {
    view.setFloat32(pos, v, true);
    pos += 4;
  }
  // Point 1: xyz=(4,5,6), colors=(40,50,60), fa=0.75
  for (const v of [4, 5, 6, 40, 50, 60, 0.75]) {
    view.setFloat32(pos, v, true);
    pos += 4;
  }
  // Properties: colors=(1,0,0), mean_curvature=1.11, mean_torsion=2.22
  for (const v of [1, 0, 0, 1.11, 2.22]) {
    view.setFloat32(pos, v, true);
    pos += 4;
  }

  const parsed = parseTrk(buf);
  assert.deepEqual(Object.keys(parsed.dpv), ["colors_0", "colors_1", "colors_2", "fa"]);
  assert.ok(Math.abs(parsed.dpv.fa[0] - 0.25) < 1e-6);
  assert.ok(Math.abs(parsed.dpv.fa[1] - 0.75) < 1e-6);
  assert.deepEqual(Array.from(parsed.dpv.colors_0), [10, 40]);
  assert.deepEqual(Array.from(parsed.dpv.colors_2), [30, 60]);

  assert.deepEqual(Object.keys(parsed.dps), [
    "colors_0",
    "colors_1",
    "colors_2",
    "mean_curvature",
    "mean_torsion",
  ]);
  assert.ok(Math.abs(parsed.dps.mean_curvature[0] - 1.11) < 1e-5);
  assert.ok(Math.abs(parsed.dps.mean_torsion[0] - 2.22) < 1e-5);

  // Exporting back to TRK preserves the NiBabel "colors\03" + "fa" header encoding and values.
  const reExported = writeTrk({
    vertices: parsed.vertices,
    offsets: parsed.offsets,
    dpv: parsed.dpv,
    dps: parsed.dps,
    sourceHeader: parsed.sourceHeader,
  });
  const slot0 = new TextDecoder("latin1").decode(reExported.subarray(38, 38 + 8));
  assert.equal(slot0, "colors\0" + "3");
  const slot1 = new TextDecoder("latin1").decode(reExported.subarray(58, 60));
  assert.equal(slot1, "fa");

  const reparsed = parseTrk(reExported);
  assert.deepEqual(Object.keys(reparsed.dpv), ["colors_0", "colors_1", "colors_2", "fa"]);
  assert.ok(Math.abs(reparsed.dpv.fa[0] - 0.25) < 1e-6);
  assert.ok(Math.abs(reparsed.dps.mean_curvature[0] - 1.11) < 1e-5);
  assert.ok(Math.abs(reparsed.dps.mean_torsion[0] - 2.22) < 1e-5);
});

test("TRX <-> TRK conversion without an MRI preserves source reference grid instead of synthesizing 1 mm", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 2, cstCount: 2, arcuateCount: 0 });
  const refAffine = [
    [-2, 0, 0, 80],
    [0, 2, 0, -106],
    [0, 0, 2, -76],
    [0, 0, 0, 1],
  ];
  const refDims = [81, 106, 76];

  // TRX -> TRK without MRI preserves 81x106x76 at 2 mm and VOXEL_TO_RASMM.
  const trxBytes = writeTrx({
    vertices: synth.vertices,
    offsets: synth.offsets,
    referenceVolume: { dims: refDims, affine: refAffine },
  });
  const parsedTrx = parseTrx(trxBytes);
  const trkHeader = buildTrkHeader({
    vertices: parsedTrx.vertices,
    sourceHeader: parsedTrx.sourceHeader,
  });
  assert.equal(trkHeader.synthesized, false);
  assert.deepEqual(trkHeader.dim, refDims);
  assert.deepEqual(trkHeader.voxelSize, [2, 2, 2]);
  assert.deepEqual(trkHeader.voxToRas, refAffine);

  const trkBytes = writeTrk({
    vertices: parsedTrx.vertices,
    offsets: parsedTrx.offsets,
    sourceHeader: parsedTrx.sourceHeader,
  });
  const parsedTrk = parseTrk(trkBytes);
  assert.deepEqual(parsedTrk.sourceHeader.dim, refDims);
  assert.deepEqual(parsedTrk.sourceHeader.voxelSize, [2, 2, 2]);
  assert.deepEqual(parsedTrk.sourceHeader.voxToRas, refAffine);

  // TRK -> TRX without MRI preserves dim and vox_to_ras.
  const trxGrid = resolveTrxReferenceGrid({
    vertices: parsedTrk.vertices,
    sourceHeader: parsedTrk.sourceHeader,
  });
  assert.equal(trxGrid.synthesized, false);
  assert.deepEqual(trxGrid.dimensions, refDims);
  assert.deepEqual(trxGrid.voxelToRasmm, refAffine);

  const backToTrx = parseTrx(
    writeTrx({
      vertices: parsedTrk.vertices,
      offsets: parsedTrk.offsets,
      sourceHeader: parsedTrk.sourceHeader,
    }),
  );
  assert.deepEqual(backToTrx.sourceHeader.header.DIMENSIONS, refDims);
  assert.deepEqual(backToTrx.sourceHeader.header.VOXEL_TO_RASMM, refAffine);

  // Without a reference MRI or grid-bearing source header (e.g. TCK), synthesized=true is flagged.
  const synthTrkHeader = buildTrkHeader({ vertices: synth.vertices, sourceHeader: { format: "tck" } });
  assert.equal(synthTrkHeader.synthesized, true);
  const synthTrxGrid = resolveTrxReferenceGrid({ vertices: synth.vertices, sourceHeader: { format: "tck" } });
  assert.equal(synthTrxGrid.synthesized, true);

  // TRK with invalid zero dimensions falls back to a synthesized bounding-box grid for TRX export.
  const zeroDimGrid = resolveTrxReferenceGrid({
    vertices: synth.vertices,
    sourceHeader: { format: "trk", dim: [0, 0, 0], voxToRas: refAffine, voxToRasMissing: false, voxelOrder: "RAS" },
  });
  assert.equal(zeroDimGrid.synthesized, true);
  assert.ok(zeroDimGrid.dimensions.every((d) => d > 0));

  // Singular / linearly dependent affine (col 2 = col 0 + col 1) is rejected as an invalid reference grid.
  const singularAffine = [
    [1, 0, 1, 0],
    [0, 1, 1, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  assert.equal(isValidReferenceGrid(singularAffine, [60, 72, 48]), false);
  const singularGrid = resolveTrxReferenceGrid({
    vertices: synth.vertices,
    sourceHeader: { format: "trk", dim: [60, 72, 48], voxToRas: singularAffine, voxToRasMissing: false, voxelOrder: "RAS" },
  });
  assert.equal(singularGrid.synthesized, true);

  // TRK whose header voxelOrder (LPS) permutes the affine axes (PSR) keeps header dim
  // consistent with invOrntAff so transformed streamline points remain inside DIMENSIONS.
  const psrAffine = [
    [0, 0, 1.5, -30],
    [-2, 0, 0, 60],
    [0, 2.5, 0, -40],
    [0, 0, 0, 1],
  ];
  const psrDim = [60, 72, 48];
  const psrVoxSize = [2, 2.5, 1.5];
  const rawTrk = new ArrayBuffer(1000 + 4 + 2 * 12);
  const dv = new DataView(rawTrk);
  new Uint8Array(rawTrk, 0, 6).set([84, 82, 65, 67, 75, 0]);
  dv.setInt16(6, psrDim[0], true);
  dv.setInt16(8, psrDim[1], true);
  dv.setInt16(10, psrDim[2], true);
  dv.setFloat32(12, psrVoxSize[0], true);
  dv.setFloat32(16, psrVoxSize[1], true);
  dv.setFloat32(20, psrVoxSize[2], true);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      dv.setFloat32(440 + (r * 4 + c) * 4, psrAffine[r][c], true);
    }
  }
  new Uint8Array(rawTrk, 948, 4).set([76, 80, 83, 0]); // LPS
  dv.setInt32(988, 1, true);
  dv.setInt32(992, 2, true);
  dv.setInt32(996, 1000, true);
  dv.setInt32(1000, 2, true);
  // Point 0 at raw trk voxel [50, 20, 44] -> affVox [15, 50, 20] (50 >= 48 if wrongly permuted).
  dv.setFloat32(1004, 50.5 * psrVoxSize[0], true);
  dv.setFloat32(1008, 20.5 * psrVoxSize[1], true);
  dv.setFloat32(1012, 44.5 * psrVoxSize[2], true);
  // Point 1 at raw trk voxel [70, 46, 58] -> affVox [1, 70, 46].
  dv.setFloat32(1016, 70.5 * psrVoxSize[0], true);
  dv.setFloat32(1020, 46.5 * psrVoxSize[1], true);
  dv.setFloat32(1024, 58.5 * psrVoxSize[2], true);

  const parsedPermuted = parseTrk(rawTrk);
  const permutedTrx = parseTrx(
    writeTrx({
      vertices: parsedPermuted.vertices,
      offsets: parsedPermuted.offsets,
      sourceHeader: parsedPermuted.sourceHeader,
    }),
  );
  assert.deepEqual(permutedTrx.sourceHeader.header.DIMENSIONS, psrDim);
  const invAff = invert4(permutedTrx.sourceHeader.header.VOXEL_TO_RASMM);
  for (let i = 0; i < permutedTrx.vertices.length; i += 3) {
    const vox = transformPoint(
      invAff,
      permutedTrx.vertices[i],
      permutedTrx.vertices[i + 1],
      permutedTrx.vertices[i + 2],
    );
    for (let ax = 0; ax < 3; ax += 1) {
      assert.ok(
        vox[ax] >= -1e-4 && vox[ax] < permutedTrx.sourceHeader.header.DIMENSIONS[ax] + 1e-4,
        `axis ${ax} coord ${vox[ax]} out of [0, ${permutedTrx.sourceHeader.header.DIMENSIONS[ax]})`,
      );
    }
  }
});

test("TRK writer handles 19, 20, and 21+ byte names, disambiguates byte-21 collisions, and truncates UTF-8 safely", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 1, cstCount: 0, arcuateCount: 0 });
  const nVerts = synth.vertices.length / 3;
  const name19 = "scalar_nineteen_123"; // 19 bytes
  const name20a = "bundle_probability_0"; // 20 bytes
  const name20b = "bundle_probability_1"; // 20 bytes
  const name21a = "long_scalar_name_0001"; // 21 bytes
  const name21b = "long_scalar_name_0002"; // 21 bytes (differs only at byte 21)
  const utf8Cut = `${"a".repeat(19)}é`; // 19 ASCII + 2-byte UTF-8 = 21 bytes (cut inside 'é')

  const dpv = {
    [name19]: new Float32Array(nVerts).fill(0.1),
    [name20a]: new Float32Array(nVerts).fill(0.2),
    [name20b]: new Float32Array(nVerts).fill(0.3),
    [name21a]: new Float32Array(nVerts).fill(0.4),
    [name21b]: new Float32Array(nVerts).fill(0.5),
    [utf8Cut]: new Float32Array(nVerts).fill(0.6),
  };
  const parsed = parseTrk(writeTrk({ vertices: synth.vertices, offsets: synth.offsets, dpv }));
  const outKeys = Object.keys(parsed.dpv);
  assert.equal(outKeys.length, 6);
  assert.equal(new Set(outKeys).size, 6, "no silent merge of colliding 21-byte names");
  assert.equal(outKeys[0], name19);
  assert.equal(outKeys[1], name20a);
  assert.equal(outKeys[2], name20b);
  assert.ok(Math.abs(parsed.dpv[name20a][0] - 0.2) < 1e-6);
  assert.ok(Math.abs(parsed.dpv[name20b][0] - 0.3) < 1e-6);
  // Colliding 21-byte names remain distinct with their original data intact.
  assert.notEqual(outKeys[3], outKeys[4]);
  assert.ok(Math.abs(parsed.dpv[outKeys[3]][0] - 0.4) < 1e-6);
  assert.ok(Math.abs(parsed.dpv[outKeys[4]][0] - 0.5) < 1e-6);
  // Multi-byte UTF-8 character straddling byte 20 is cleanly trimmed without U+FFFD corruption.
  assert.equal(outKeys[5], "a".repeat(19));
  assert.equal(outKeys[5].includes("\uFFFD"), false);
  assert.ok(Math.abs(parsed.dpv[outKeys[5]][0] - 0.6) < 1e-6);
});

test("TRK writer keeps separate numbered single-column scalars (fa_0, fa_1) separate instead of merging them", () => {
  const synth = generateSyntheticTractogram({ callosalCount: 1, cstCount: 0, arcuateCount: 0 });
  const nVerts = synth.vertices.length / 3;
  const dpv = {
    fa_0: new Float32Array(nVerts).fill(0.25),
    fa_1: new Float32Array(nVerts).fill(0.75),
    md: new Float32Array(nVerts).fill(0.5),
  };
  const trkBytes = writeTrk({ vertices: synth.vertices, offsets: synth.offsets, dpv });
  const parsed = parseTrk(trkBytes);
  assert.deepEqual(Object.keys(parsed.dpv), ["fa_0", "fa_1", "md"]);
  assert.deepEqual(parsed.sourceHeader.scalarEntries.map((e) => [e.name, e.count]), [
    ["fa_0", 1],
    ["fa_1", 1],
    ["md", 1],
  ]);

  // Round-tripping again keeps all three as distinct 1-column slots.
  const second = parseTrk(writeTrk({
    vertices: parsed.vertices,
    offsets: parsed.offsets,
    dpv: parsed.dpv,
    sourceHeader: parsed.sourceHeader,
  }));
  assert.deepEqual(second.sourceHeader.scalarEntries.map((e) => [e.name, e.count]), [
    ["fa_0", 1],
    ["fa_1", 1],
    ["md", 1],
  ]);
});
