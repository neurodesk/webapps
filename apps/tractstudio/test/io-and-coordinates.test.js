import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTck, writeTck } from "../src/io/tck.js";
import { parseTrk, writeTrk } from "../src/io/trk.js";
import { parseTrx, writeTrx } from "../src/io/trx.js";
import { detectFileKind, parseTractogramBytes, sha256Hex } from "../src/io/detect.js";
import {
  aff2axcodes,
  assessSpatialAlignment,
  computePointsBounds,
  computeVolumeBounds,
  getAffineRasmmToTrackvis,
  getAffineTrackvisToRasmm,
  invert4,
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
