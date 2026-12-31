import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  applyAffinePoint,
  getAffineTrackvisToRasmm,
  invert4,
  parseTckBuffer,
  parseTrkBuffer,
} from "../src/engine/streamlines.js";
import {
  binaryClosing3D,
  computeTractEnvelope,
  estimateNumParcels,
  flipStreamline,
  isFlipped,
  parcellateBinaryMask,
  parcellateStreamlines,
  postprocessParcellation,
  quickBundles,
  resampleStreamline,
} from "../src/engine/parcellation.js";
import { computeMeshMetrics } from "../src/engine/marching-cubes.js";
import {
  extractRoiFeatures,
  extractTractFeatures,
  formatLongCsv,
  formatWideCsv,
} from "../src/engine/radiomics.js";
import {
  decodeMaskVolume,
  decodeScalarVolume,
  runRadtractPipeline,
  suggestBinWidth,
} from "../src/engine/pipeline.js";

function makeSyntheticTrkBuffer(
  streamlines,
  { dim = [10, 10, 10], voxelSize = [2, 2, 2], hdrSize = 1000, nCountOverride = null, trailingBytes = 0 } = {},
) {
  const header = new ArrayBuffer(1000);
  const bytes = new Uint8Array(header);
  const view = new DataView(header);
  for (let i = 0; i < 5; i += 1) bytes[i] = "TRACK".charCodeAt(i);
  view.setInt16(6, dim[0], true);
  view.setInt16(8, dim[1], true);
  view.setInt16(10, dim[2], true);
  view.setFloat32(12, voxelSize[0], true);
  view.setFloat32(16, voxelSize[1], true);
  view.setFloat32(20, voxelSize[2], true);
  view.setFloat32(440 + 0 * 4, voxelSize[0], true);
  view.setFloat32(440 + 5 * 4, voxelSize[1], true);
  view.setFloat32(440 + 10 * 4, voxelSize[2], true);
  view.setFloat32(440 + 15 * 4, 1, true);
  bytes[948] = "R".charCodeAt(0);
  bytes[949] = "A".charCodeAt(0);
  bytes[950] = "S".charCodeAt(0);
  view.setInt32(988, nCountOverride ?? streamlines.length, true);
  view.setInt32(996, hdrSize, true);

  let bodyBytes = 0;
  for (const sl of streamlines) bodyBytes += 4 + sl.length * 4;
  const full = new ArrayBuffer(1000 + bodyBytes + trailingBytes);
  new Uint8Array(full).set(bytes, 0);
  const outView = new DataView(full);
  let off = 1000;
  for (const sl of streamlines) {
    outView.setInt32(off, sl.length / 3, true);
    off += 4;
    for (let i = 0; i < sl.length; i += 1) {
      outView.setFloat32(off, sl[i], true);
      off += 4;
    }
  }
  return full;
}

function makeSyntheticTckBuffer(
  streamlines,
  {
    headerText = "mrtrix tracks\ndatatype: Float32LE\nfile: . 64\nEND\n",
    includeEof = true,
    trailingBytes = 0,
  } = {},
) {
  const headerBytes = new Uint8Array(64);
  for (let i = 0; i < headerText.length; i += 1) headerBytes[i] = headerText.charCodeAt(i);
  let totalFloats = 0;
  for (const sl of streamlines) totalFloats += sl.length + 3;
  if (includeEof) totalFloats += 3;
  const buf = new ArrayBuffer(64 + totalFloats * 4 + trailingBytes);
  new Uint8Array(buf).set(headerBytes, 0);
  const view = new DataView(buf);
  let off = 64;
  for (const sl of streamlines) {
    for (let i = 0; i < sl.length; i += 1) {
      view.setFloat32(off, sl[i], true);
      off += 4;
    }
    view.setFloat32(off, Number.NaN, true); off += 4;
    view.setFloat32(off, Number.NaN, true); off += 4;
    view.setFloat32(off, Number.NaN, true); off += 4;
  }
  if (includeEof) {
    view.setFloat32(off, Number.POSITIVE_INFINITY, true); off += 4;
    view.setFloat32(off, Number.POSITIVE_INFINITY, true); off += 4;
    view.setFloat32(off, Number.POSITIVE_INFINITY, true);
  }
  return buf;
}

function makeSyntheticNiftiBuffer(
  data,
  dims,
  {
    spacing = [1, 1, 1],
    datatype = 16,
    xyztUnits = 2,
    dim0 = 3,
    dim4 = 1,
  } = {},
) {
  const bpp = datatype === 2 ? 1 : datatype === 4 ? 2 : 4;
  const buf = new ArrayBuffer(352 + data.length * bpp);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, dim0, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  view.setInt16(48, dim4, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bpp * 8, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, spacing[0], true);
  view.setFloat32(84, spacing[1], true);
  view.setFloat32(88, spacing[2], true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  bytes[123] = xyztUnits;
  view.setInt16(254, 1, true); // sform_code = 1
  view.setFloat32(280, spacing[0], true);
  view.setFloat32(300, spacing[1], true);
  view.setFloat32(320, spacing[2], true);
  bytes[344] = 0x6e; // 'n'
  bytes[345] = 0x2b; // '+'
  bytes[346] = 0x31; // '1'
  bytes[347] = 0x00;

  for (let i = 0; i < data.length; i += 1) {
    const off = 352 + i * bpp;
    if (datatype === 2) view.setUint8(off, data[i]);
    else if (datatype === 4) view.setInt16(off, data[i], true);
    else if (datatype === 8) view.setInt32(off, data[i], true);
    else view.setFloat32(off, data[i], true);
  }
  return buf;
}

test("TRK and TCK parsers convert coordinates into RAS+ mm and reject malformed inputs", async () => {
  const trkBuf = makeSyntheticTrkBuffer([new Float32Array([1, 1, 1, 11, 1, 1])], {
    dim: [10, 10, 10],
    voxelSize: [2, 2, 2],
  });
  const trk = await parseTrkBuffer(trkBuf);
  assert.equal(trk.format, "trk");
  assert.equal(trk.streamlines.length, 1);
  assert.ok(Math.abs(trk.streamlines[0][0] - 0) < 1e-5);
  assert.ok(Math.abs(trk.streamlines[0][3] - 10) < 1e-5);

  const aff = getAffineTrackvisToRasmm({
    dim: [10, 10, 10],
    voxelSize: [2, 2, 2],
    voxelOrder: "RAS",
    voxToRas: [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]],
  });
  const inv = invert4(aff);
  const roundtrip = applyAffinePoint(inv, ...applyAffinePoint(aff, 3, 5, 7));
  assert.ok(Math.abs(roundtrip[0] - 3) < 1e-9);
  assert.ok(Math.abs(roundtrip[1] - 5) < 1e-9);
  assert.ok(Math.abs(roundtrip[2] - 7) < 1e-9);

  // Strict TRK rejections: invalid header size, truncated n_count, trailing bytes, non-finite coordinate
  await assert.rejects(
    () => parseTrkBuffer(makeSyntheticTrkBuffer([new Float32Array([1, 1, 1, 3, 1, 1])], { hdrSize: 999 })),
    /header size/i,
  );
  await assert.rejects(
    () => parseTrkBuffer(makeSyntheticTrkBuffer([new Float32Array([1, 1, 1, 3, 1, 1])], { nCountOverride: 5 })),
    /truncated/i,
  );
  await assert.rejects(
    () => parseTrkBuffer(makeSyntheticTrkBuffer([new Float32Array([1, 1, 1, 3, 1, 1]), new Float32Array([2, 2, 2, 4, 2, 2])], { nCountOverride: 1 })),
    /trailing/i,
  );
  await assert.rejects(
    () => parseTrkBuffer(makeSyntheticTrkBuffer([new Float32Array([1, Number.NaN, 1, 3, 1, 1])])),
    /non-finite/i,
  );

  const tckBuf = makeSyntheticTckBuffer([
    new Float32Array([0, 0, 0, 10, 0, 0]),
    new Float32Array([0, 2, 0, 10, 2, 0]),
  ]);
  const tck = parseTckBuffer(tckBuf);
  assert.equal(tck.format, "tck");
  assert.equal(tck.streamlines.length, 2);
  assert.equal(tck.streamlines[1][4], 2);

  // Strict TCK rejections: external file, unsupported datatype, offset inside header, missing EOF, misaligned payload, trailing tuple after EOF
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], {
      headerText: "mrtrix tracks\ndatatype: Float32LE\nfile: other.tck 64\nEND\n",
    })),
    /external/i,
  );
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], {
      headerText: "mrtrix tracks\ndatatype: Int16LE\nfile: . 64\nEND\n",
    })),
    /datatype/i,
  );
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], {
      headerText: "mrtrix tracks\ndatatype: Float32LE\nfile: . 10\nEND\n",
    })),
    /offset/i,
  );
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], { includeEof: false })),
    /end-of-file|sentinel/i,
  );
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], { trailingBytes: 4 })),
    /aligned|truncated/i,
  );
  assert.throws(
    () => parseTckBuffer(makeSyntheticTckBuffer([new Float32Array([0, 0, 0, 5, 0, 0])], { trailingBytes: 12 })),
    /trailing/i,
  );
});

test("streamline resampling, orientation, parcel count estimation, and QuickBundles clustering", () => {
  const sl = new Float32Array([0, 0, 0, 10, 0, 0, 20, 0, 0]);
  const res = resampleStreamline(sl, 5);
  assert.equal(res.length, 15);
  assert.deepEqual(
    [res[0], res[3], res[6], res[9], res[12]],
    [0, 5, 10, 15, 20],
  );

  const rev = flipStreamline(res);
  assert.equal(isFlipped(rev, res), true);
  assert.equal(isFlipped(res, res), false);

  const est = estimateNumParcels([sl], [2, 2, 2], 5);
  assert.equal(est, 3);

  const bundle = [
    new Float32Array([0, 0, 0, 20, 0, 0]),
    new Float32Array([20, 0.2, 0, 0, 0.2, 0]),
    new Float32Array([0, 10, 0, 20, 10, 0]),
  ];
  const clustersTight = quickBundles(bundle, 2.0, 5);
  assert.equal(clustersTight.length, 2);
  const clustersWide = quickBundles(bundle, 9999.0, 5);
  assert.equal(clustersWide.length, 1);
});

test("tract parcellation orders parcels in centerline, hyperplane, and geodesic modes and rejects degenerate masks", () => {
  const dims = [20, 8, 8];
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const spacing = [1, 1, 1];

  const streamlines = [];
  for (let dy = 0; dy <= 2; dy += 1) {
    for (let dz = 0; dz <= 2; dz += 1) {
      const y = 3 + dy * 0.5;
      const z = 3 + dz * 0.5;
      const pts = [];
      for (let x = 2; x <= 17; x += 1) pts.push(x, y, z);
      streamlines.push(new Float32Array(pts));
    }
  }

  const startData = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (let z = 2; z <= 5; z += 1) {
    for (let y = 2; y <= 5; y += 1) {
      startData[2 + y * dims[0] + z * dims[0] * dims[1]] = 1;
    }
  }
  const startRegion = { data: startData, dims, affine };

  const env = computeTractEnvelope(streamlines, dims, affine);
  const envCount = env.reduce((s, v) => s + v, 0);
  assert.ok(envCount >= 40, `Expected tubular envelope >= 40 voxels, got ${envCount}`);
  const closed = binaryClosing3D(env, dims);
  assert.ok(closed.reduce((s, v) => s + v, 0) >= envCount);

  for (const mode of ["centerline", "hyperplane"]) {
    const res = parcellateStreamlines({
      streamlines,
      dims,
      affine,
      voxelSize: spacing,
      startRegion,
      numParcels: 4,
      parcellationType: mode,
    });
    assert.equal(res.numParcels, 4);
    const meanX = [0, 0, 0, 0];
    const counts = [0, 0, 0, 0];
    for (let z = 0; z < dims[2]; z += 1) {
      for (let y = 0; y < dims[1]; y += 1) {
        for (let x = 0; x < dims[0]; x += 1) {
          const lbl = res.parcellation[x + y * dims[0] + z * dims[0] * dims[1]];
          if (lbl >= 1 && lbl <= 4) {
            meanX[lbl - 1] += x;
            counts[lbl - 1] += 1;
          }
        }
      }
    }
    for (let p = 0; p < 4; p += 1) {
      assert.ok(counts[p] > 0, `${mode}: parcel ${p + 1} should be non-empty`);
      meanX[p] /= counts[p];
    }
    assert.ok(
      meanX[0] < meanX[1] && meanX[1] < meanX[2] && meanX[2] < meanX[3],
      `${mode}: expected strictly increasing parcel centroids along X, got ${meanX.join(", ")}`,
    );
  }

  // Mask-only geodesic parcellation: fixed count and auto count (numParcels = 0)
  const geo = parcellateBinaryMask({
    maskData: env,
    dims,
    affine,
    voxelSize: spacing,
    numParcels: 4,
    startRegion,
  });
  assert.deepEqual(geo.labels, [1, 2, 3, 4]);

  const geoAuto = parcellateBinaryMask({
    maskData: env,
    dims,
    affine,
    voxelSize: spacing,
    numParcels: 0,
    startRegion,
  });
  assert.ok(geoAuto.numParcels >= 2 && geoAuto.numParcels <= 6);

  // Single-parcel streamline mode must return complete provenance
  const oneParc = parcellateStreamlines({
    streamlines,
    dims,
    affine,
    voxelSize: spacing,
    startRegion,
    numParcels: 1,
    parcellationType: "hyperplane",
  });
  assert.deepEqual(oneParc.labels, [1]);
  assert.equal(oneParc.requestedParcels, 1);
  assert.equal(oneParc.svmConvergence, null);

  // Postprocessing tie-breaking must choose the smallest positive label (matching scipy.stats.mode)
  const tieVol = new Uint8Array(27);
  tieVol[0 + 1 * 3 + 1 * 9] = 5;
  tieVol[1 + 1 * 3 + 1 * 9] = 5;
  tieVol[2 + 1 * 3 + 1 * 9] = 2;
  tieVol[1 + 2 * 3 + 1 * 9] = 2;
  const smoothed = postprocessParcellation(tieVol, [3, 3, 3]);
  assert.equal(smoothed[1 + 1 * 3 + 1 * 9], 2, "Equal neighborhood votes must pick smallest positive label");

  // Disconnected binary mask must throw for BOTH numParcels = 1 and numParcels = 2, even when startRegion seeds BOTH components
  const disconn = new Uint8Array(dims[0] * dims[1] * dims[2]);
  const bothSeeds = new Uint8Array(dims[0] * dims[1] * dims[2]);
  disconn[1 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  disconn[2 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  disconn[4 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  disconn[5 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  bothSeeds[1 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  bothSeeds[4 + 3 * dims[0] + 3 * dims[0] * dims[1]] = 1;
  for (const np of [1, 2]) {
    assert.throws(
      () => parcellateBinaryMask({
        maskData: disconn,
        dims,
        affine,
        voxelSize: spacing,
        numParcels: np,
        startRegion: { data: bothSeeds, dims, affine },
      }),
      /disconnected/i,
    );
  }

  // Single-voxel zero geodesic extent must throw
  const singleVox = new Uint8Array(dims[0] * dims[1] * dims[2]);
  singleVox[4 + 4 * dims[0] + 4 * dims[0] * dims[1]] = 1;
  assert.throws(
    () => parcellateBinaryMask({ maskData: singleVox, dims, affine, voxelSize: spacing, numParcels: 2 }),
    /zero geodesic extent/i,
  );
});

test("Marching Cubes matches exact PyRadiomics 3.1.0 values on 1x1x1, 2x2x2, and 4-voxel diagonal ambiguous cases", () => {
  const spacing = [1.25, 1.5, 2.0];
  const mask1 = new Uint8Array(27);
  mask1[1 + 1 * 3 + 1 * 9] = 1;
  const m1 = computeMeshMetrics(mask1, [3, 3, 3], spacing);
  assert.ok(Math.abs(m1.MeshVolume - 0.625) < 1e-12);
  assert.ok(Math.abs(m1.SurfaceArea - Math.sqrt(1.875 ** 2 + 3.0 ** 2 + 2.5 ** 2)) < 1e-12);
  assert.ok(Math.abs(m1.Maximum3DDiameter - 2.0) < 1e-12);
  assert.ok(Math.abs(m1.Maximum2DDiameterSlice - 1.5) < 1e-12);
  assert.ok(Math.abs(m1.Maximum2DDiameterColumn - 2.0) < 1e-12);
  assert.ok(Math.abs(m1.Maximum2DDiameterRow - 2.0) < 1e-12);

  const mask2 = new Uint8Array(64);
  for (let z = 1; z <= 2; z += 1) {
    for (let y = 1; y <= 2; y += 1) {
      for (let x = 1; x <= 2; x += 1) {
        mask2[x + y * 4 + z * 16] = 1;
      }
    }
  }
  const m2 = computeMeshMetrics(mask2, [4, 4, 4], spacing);
  const [sx, sy, sz] = spacing;
  const exact2x2x2Area =
    2 * (sx * sy + sy * sz + sz * sx) +
    4 * (sx * Math.hypot(0.5 * sy, 0.5 * sz) + sy * Math.hypot(0.5 * sx, 0.5 * sz) + sz * Math.hypot(0.5 * sx, 0.5 * sy)) +
    Math.sqrt((sx * sy) ** 2 + (sy * sz) ** 2 + (sz * sx) ** 2);
  assert.ok(Math.abs(m2.MeshVolume - 21.25) < 1e-12);
  assert.ok(Math.abs(m2.SurfaceArea - exact2x2x2Area) < 1e-12);
  assert.ok(Math.abs(m2.Maximum3DDiameter - Math.sqrt(19.8125)) < 1e-12);
  assert.ok(Math.abs(m2.Maximum2DDiameterSlice - 3.25) < 1e-12);
  assert.ok(Math.abs(m2.Maximum2DDiameterColumn - Math.sqrt(17.5625)) < 1e-12);
  assert.ok(Math.abs(m2.Maximum2DDiameterRow - Math.sqrt(18.25)) < 1e-12);

  // 4-voxel diagonal checkerboard (PyRadiomics cshape.c bit-7 folding & (Z,Y,X) corner parity)
  const diag4 = new Uint8Array(64);
  diag4[1 + 1 * 4 + 1 * 16] = 1;
  diag4[2 + 2 * 4 + 1 * 16] = 1;
  diag4[2 + 1 * 4 + 2 * 16] = 1;
  diag4[1 + 2 * 4 + 2 * 16] = 1;
  const md = computeMeshMetrics(diag4, [4, 4, 4], [1, 1, 1]);
  assert.ok(Math.abs(md.MeshVolume - 1.0) < 1e-12, `Expected MeshVolume 1.0, got ${md.MeshVolume}`);
  assert.ok(Math.abs(md.SurfaceArea - 4 * Math.sqrt(3)) < 1e-12, `Expected SurfaceArea 4*sqrt(3), got ${md.SurfaceArea}`);
});

test("IBSI radiomics matches PyRadiomics 3.1.0 edge cases (GLRLM valid angles, bin edges, bin guard, NaN exclusion)", () => {
  // 1. GLRLM single-slice 2x2x1 uniform ROI: PyRadiomics excludes out-of-plane directions -> LRE === 3.0
  const sliceImg = new Float32Array(27).fill(0.5);
  const sliceMask = new Uint8Array(27);
  sliceMask[1 + 1 * 3 + 1 * 9] = 1;
  sliceMask[2 + 1 * 3 + 1 * 9] = 1;
  sliceMask[1 + 2 * 3 + 1 * 9] = 1;
  sliceMask[2 + 2 * 3 + 1 * 9] = 1;
  const rSlice = extractRoiFeatures(sliceImg, sliceMask, [3, 3, 3], [1, 1, 1], 1, { binWidth: 0.02 });
  assert.ok(Math.abs(rSlice.glrlm.LongRunEmphasis - 3.0) < 1e-12, `Expected LRE 3.0, got ${rSlice.glrlm.LongRunEmphasis}`);
  assert.ok(Math.abs(rSlice.glcm.JointAverage - 2.0) < 1e-12, `Expected uniform 0.5 JointAverage 2.0, got ${rSlice.glcm.JointAverage}`);
  assert.ok(Math.abs(rSlice.glrlm.HighGrayLevelRunEmphasis - 4.0) < 1e-12);

  // 2. NumPy arange + digitize boundary parity: [0.5, 0.75, 1.0] at binWidth 0.02 -> bins [2, 14, 26]
  const lineImg = new Float32Array(27);
  const lineMask = new Uint8Array(27);
  lineImg[0 + 1 * 3 + 1 * 9] = 0.5;
  lineImg[1 + 1 * 3 + 1 * 9] = 0.75;
  lineImg[2 + 1 * 3 + 1 * 9] = 1.0;
  lineMask[0 + 1 * 3 + 1 * 9] = 1;
  lineMask[1 + 1 * 3 + 1 * 9] = 1;
  lineMask[2 + 1 * 3 + 1 * 9] = 1;
  const rLine = extractRoiFeatures(lineImg, lineMask, [3, 3, 3], [1, 1, 1], 1, { binWidth: 0.02 });
  assert.ok(Math.abs(rLine.glcm.Contrast - 144.0) < 1e-12, `Expected Contrast 144.0, got ${rLine.glcm.Contrast}`);
  assert.ok(Math.abs(rLine.glcm.JointAverage - 14.0) < 1e-12, `Expected JointAverage 14.0, got ${rLine.glcm.JointAverage}`);

  // 3. Excessive bin count throws actionable memory-limit error
  assert.throws(
    () => extractRoiFeatures(lineImg, lineMask, [3, 3, 3], [1, 1, 1], 1, { binWidth: 1e-6 }),
    /memory limit|exceeding/i,
  );

  // 4. NGTDM isolated ROI voxel parity with PyRadiomics 3.1.0 (isolated voxels count with diff = 0)
  const isoImg = new Float32Array(125);
  const isoMask = new Uint8Array(125);
  const isoIdx = (x, y, z) => x + y * 5 + z * 25;
  isoImg[isoIdx(1, 1, 1)] = 0.2; isoMask[isoIdx(1, 1, 1)] = 1;
  isoImg[isoIdx(2, 1, 1)] = 0.4; isoMask[isoIdx(2, 1, 1)] = 1;
  isoImg[isoIdx(1, 2, 1)] = 0.6; isoMask[isoIdx(1, 2, 1)] = 1;
  isoImg[isoIdx(4, 4, 4)] = 0.8; isoMask[isoIdx(4, 4, 4)] = 1;
  const rIso = extractRoiFeatures(isoImg, isoMask, [5, 5, 5], [1, 1, 1], 1, { binWidth: 0.2 });
  assert.ok(Math.abs(rIso.ngtdm.Busyness - 0.15) < 1e-12);
  assert.ok(Math.abs(rIso.ngtdm.Coarseness - 4 / 3) < 1e-12);
  assert.ok(Math.abs(rIso.ngtdm.Complexity - 3.75) < 1e-12);
  assert.ok(Math.abs(rIso.ngtdm.Contrast - 0.15625) < 1e-12);
  assert.ok(Math.abs(rIso.ngtdm.Strength - 20 / 3) < 1e-12);

  // 5. Non-finite voxels are excluded cleanly without corrupting first-order or texture features
  const nanImg = new Float32Array(lineImg);
  nanImg[0 + 1 * 3 + 1 * 9] = Number.NaN;
  const rNan = extractRoiFeatures(nanImg, lineMask, [3, 3, 3], [1, 1, 1], 1, { binWidth: 0.02 });
  assert.equal(rNan.excludedNonFiniteVoxels, 1);
  assert.equal(rNan.finiteVoxels, 2);
  assert.ok(Number.isFinite(rNan.firstorder.Mean));
  assert.ok(Math.abs(rNan.firstorder.Mean - 0.875) < 1e-12);

  // All non-finite ROI throws clearly
  const allNan = new Float32Array(27).fill(Number.NaN);
  assert.throws(
    () => extractRoiFeatures(allNan, lineMask, [3, 3, 3], [1, 1, 1], 1, { binWidth: 0.02 }),
    /only non-finite/i,
  );
});

test("IBSI radiomics extracts all 105 features across 7 classes and formats RadTract CSVs", () => {
  const dims = [8, 8, 8];
  const spacing = [1.5, 1.5, 1.5];
  const total = 512;
  const img = new Float32Array(total);
  const parc = new Uint8Array(total);

  for (let z = 2; z <= 4; z += 1) {
    for (let y = 2; y <= 4; y += 1) {
      for (let x = 1; x <= 6; x += 1) {
        const idx = x + y * 8 + z * 64;
        parc[idx] = x <= 3 ? 1 : 2;
        img[idx] = 0.25 + 0.08 * x + 0.03 * y + 0.02 * z;
      }
    }
  }

  assert.equal(suggestBinWidth(img, parc), 0.02);
  const single = extractRoiFeatures(img, parc, dims, spacing, 1, { binWidth: 0.02 });
  assert.equal(single.voxels, 27);
  assert.equal(Object.keys(single.shape).length, 14);
  assert.equal(Object.keys(single.firstorder).length, 18);
  assert.equal(Object.keys(single.glcm).length, 22);
  assert.equal(Object.keys(single.glrlm).length, 16);
  assert.equal(Object.keys(single.glszm).length, 16);
  assert.equal(Object.keys(single.gldm).length, 14);
  assert.equal(Object.keys(single.ngtdm).length, 5);
  assert.ok(Math.abs(single.shape.VoxelVolume - 27 * 1.5 ** 3) < 1e-9);
  assert.ok(single.firstorder.Mean > 0.45 && single.firstorder.Mean < 0.65);

  const full = extractTractFeatures({
    imageData: img,
    parcellation: parc,
    dims,
    spacing,
    mapName: "fa.nii.gz",
    parcellationName: "tract_parcellation.nii.gz",
    binWidth: 0.02,
  });
  assert.equal(full.rows.length, 315);
  for (const r of full.rows) {
    assert.ok(Number.isFinite(r.value), `Non-finite feature ${r.parcel} ${r.feature_type} ${r.feature}`);
  }

  const longCsv = formatLongCsv(full.rows);
  assert.equal(longCsv.trim().split("\n").length, 316);
  const wideCsv = formatWideCsv(full.rows);
  const wideLines = wideCsv.trim().split("\n");
  assert.equal(wideLines.length, 4);
  assert.equal(wideLines[0].split(",").length, 107);
});

test("pipeline preserves sparse >255 existing labels, deduplicates map names, scales units, and rejects invalid inputs", async () => {
  const dims = [6, 6, 6];
  const total = 216;
  const imgA = new Float32Array(total);
  const imgB = new Float32Array(total);
  const sparseMask = new Int16Array(total);
  for (let z = 1; z <= 3; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      for (let x = 1; x <= 4; x += 1) {
        const idx = x + y * 6 + z * 36;
        sparseMask[idx] = x <= 2 ? 10 : 300;
        imgA[idx] = 0.2 + 0.1 * x + 0.02 * y;
        imgB[idx] = 0.5 + 0.05 * x + 0.03 * z;
      }
    }
  }

  // Meter xyzt_units (code 1) scales 0.002 m -> 2.0 mm
  const meterBuf = makeSyntheticNiftiBuffer(imgA, dims, { spacing: [0.002, 0.002, 0.002], xyztUnits: 1 });
  const meterVol = await decodeScalarVolume(meterBuf, "meter.nii");
  assert.ok(Math.abs(meterVol.spacing[0] - 2.0) < 1e-6);

  // 4D scalar map rejection
  const buf4d = makeSyntheticNiftiBuffer(new Float32Array(total * 2), dims, { dim0: 4, dim4: 2 });
  await assert.rejects(() => decodeScalarVolume(buf4d, "dwi4d.nii"), /4D|3D/i);

  // Non-integer mask rejection
  const floatMask = new Float32Array(total);
  floatMask[10] = 1.5;
  await assert.rejects(
    () => decodeMaskVolume(makeSyntheticNiftiBuffer(floatMask, dims, { datatype: 16 }), "bad_mask.nii"),
    /integer/i,
  );

  // Pipeline with large Int32 existing labels (16777216, 16777217, 2147483647) + colliding duplicate map names
  const bigMask = new Int32Array(total);
  for (let z = 1; z <= 3; z += 1) {
    for (let y = 1; y <= 3; y += 1) {
      bigMask[1 + y * 6 + z * 36] = 16_777_216;
      bigMask[2 + y * 6 + z * 36] = 16_777_217;
      bigMask[3 + y * 6 + z * 36] = 2_147_483_647;
    }
  }
  const s1 = await decodeScalarVolume(makeSyntheticNiftiBuffer(imgA, dims), "fa.nii.gz");
  const s2 = await decodeScalarVolume(makeSyntheticNiftiBuffer(imgB, dims), "fa.nii.gz");
  const s3 = await decodeScalarVolume(makeSyntheticNiftiBuffer(imgB, dims), "fa_2.nii.gz");
  const mVol = await decodeMaskVolume(makeSyntheticNiftiBuffer(bigMask, dims, { datatype: 8 }), "labels.nii.gz");
  assert.deepEqual(mVol.uniqueLabels, [16_777_216, 16_777_217, 2_147_483_647]);

  // Incompatible method on mask must throw rather than silently substituting
  await assert.rejects(
    () => runRadtractPipeline({
      scalarMaps: [s1],
      tract: { kind: "mask", ...mVol },
      parcellationType: "hyperplane",
      numParcels: 2,
    }),
    /requires a \.trk\/\.tck streamline/i,
  );

  const res = await runRadtractPipeline({
    scalarMaps: [s1, s2, s3],
    tract: { kind: "mask", ...mVol },
    parcellationType: "existing",
    binWidth: 0.02,
  });
  assert.deepEqual(res.labels, [16_777_216, 16_777_217, 2_147_483_647]);
  assert.equal(res.numParcels, 3);
  assert.deepEqual(res.maps.map((m) => m.name), ["fa.nii.gz", "fa_3.nii.gz", "fa_2.nii.gz"]);

  // Output NIfTI preserves exact Int32 labels, while displayNifti compacts them to [1, 2, 3] for NiiVue
  const roundtripParc = await decodeMaskVolume(res.parcellationNifti, res.parcellationName);
  assert.deepEqual(roundtripParc.uniqueLabels, [16_777_216, 16_777_217, 2_147_483_647]);
  assert.ok(res.displayNifti, "Expected compact displayNifti for labels > 255");
  const displayVol = await decodeMaskVolume(res.displayNifti, "display.nii");
  assert.deepEqual(displayVol.uniqueLabels, [1, 2, 3]);

  // Wide CSV preserves all 3 maps without collision (header + 3 maps x 4 ROIs = 13 lines)
  const wideLines = res.wideCsv.trim().split("\n");
  assert.equal(wideLines.length, 13);
  assert.ok(wideLines.some((l) => l.startsWith("fa.nii.gz,P2147483647,")));
  assert.ok(wideLines.some((l) => l.startsWith("fa_3.nii.gz,P16777217,")));
  assert.ok(wideLines.some((l) => l.startsWith("fa_2.nii.gz,P16777216,")));

  // Stack-safety: 1,440 labels (151,305 rows) must not overflow the call stack
  const manyDims = [12, 12, 10];
  const manyN = 1440;
  const manyImg = new Float32Array(manyN);
  const manyLabels = new Int16Array(manyN);
  for (let i = 0; i < manyN; i += 1) {
    manyImg[i] = 0.2 + (i % 10) * 0.05;
    manyLabels[i] = i + 1;
  }
  const manyS = await decodeScalarVolume(makeSyntheticNiftiBuffer(manyImg, manyDims), "many.nii.gz");
  const manyM = await decodeMaskVolume(makeSyntheticNiftiBuffer(manyLabels, manyDims, { datatype: 4 }), "many_lbl.nii.gz");
  const manyRes = await runRadtractPipeline({
    scalarMaps: [manyS],
    tract: { kind: "mask", ...manyM },
    parcellationType: "existing",
    binWidth: 0.05,
  });
  assert.equal(manyRes.numParcels, 1440);
  assert.equal(manyRes.rows.length, 1441 * 105);

  // Combined output-row budget: 10 maps x 1,441 ROIs x 105 features = 1,513,050 rows exceeds MAX_FEATURE_ROWS
  await assert.rejects(
    () => runRadtractPipeline({
      scalarMaps: Array.from({ length: 10 }, (_, idx) => ({ ...manyS, name: `m${idx}.nii.gz` })),
      tract: { kind: "mask", ...manyM },
      parcellationType: "existing",
      binWidth: 0.05,
    }),
    /output budget/i,
  );
});

// Optional container parity check when reference outputs from CVMFS radtract_0.2.4 are present in $TMPDIR
const refDir = process.env.TMPDIR ? join(process.env.TMPDIR, "radtract-ref") : null;
if (refDir && existsSync(join(refDir, "out/test_hyperplane_features_nofilter.csv"))) {
  test("real-data parity against CVMFS radtract_0.2.4 reference container (HCP 1.25mm)", async () => {
    const fa = await decodeScalarVolume(await readFile(join(refDir, "test_data/test_map.nii.gz")), "test_map.nii.gz");
    const trk = await parseTrkBuffer(await readFile(join(refDir, "test_data/test_tract.trk")));
    const start = await decodeMaskVolume(await readFile(join(refDir, "test_data/test_tract_b.nii.gz")));
    const envRef = await decodeMaskVolume(await readFile(join(refDir, "test_data/test_tract_envelope.nii.gz")));
    const clRef = await decodeMaskVolume(await readFile(join(refDir, "out/test_centerline.nii.gz")));
    const hpRef = await decodeMaskVolume(await readFile(join(refDir, "out/test_hyperplane.nii.gz")));

    const cl = parcellateStreamlines({
      streamlines: trk.streamlines,
      dims: fa.dims,
      affine: fa.affine,
      voxelSize: fa.spacing,
      binaryEnvelope: envRef.data,
      startRegion: start,
      numParcels: 17,
      parcellationType: "centerline",
    });
    let clMismatch = 0;
    for (let i = 0; i < cl.parcellation.length; i += 1) {
      if (cl.parcellation[i] !== clRef.data[i]) clMismatch += 1;
    }
    assert.equal(clMismatch, 0, "Centerline parcellation must match container voxel-for-voxel");

    const hp = parcellateStreamlines({
      streamlines: trk.streamlines,
      dims: fa.dims,
      affine: fa.affine,
      voxelSize: fa.spacing,
      binaryEnvelope: envRef.data,
      startRegion: start,
      numParcels: 17,
      parcellationType: "hyperplane",
    });
    let hpMismatch = 0;
    for (let i = 0; i < hp.parcellation.length; i += 1) {
      if (hp.parcellation[i] !== hpRef.data[i]) hpMismatch += 1;
    }
    assert.equal(hpMismatch, 0, "Hyperplane SVM-RBF parcellation must match container voxel-for-voxel");

    const postprocPath = join(refDir, "out/test_centerline_postproc.nii.gz");
    if (existsSync(postprocPath)) {
      const ppRef = await decodeMaskVolume(await readFile(postprocPath));
      const pp = parcellateStreamlines({
        streamlines: trk.streamlines,
        dims: fa.dims,
        affine: fa.affine,
        voxelSize: fa.spacing,
        binaryEnvelope: envRef.data,
        startRegion: start,
        numParcels: 17,
        parcellationType: "centerline",
        postprocess: true,
      });
      let ppMismatch = 0;
      for (let i = 0; i < pp.parcellation.length; i += 1) {
        if (pp.parcellation[i] !== ppRef.data[i]) ppMismatch += 1;
      }
      assert.equal(ppMismatch, 0, "Postprocessed parcellation must match container voxel-for-voxel");
    }

    const feats = extractTractFeatures({
      imageData: fa.data,
      parcellation: hp.parcellation,
      dims: fa.dims,
      spacing: fa.spacing,
      mapName: "test_map.nii.gz",
      parcellationName: "test_hyperplane.nii.gz",
      binWidth: 0.02,
    });
    const refLines = (await readFile(join(refDir, "out/test_hyperplane_features_nofilter.csv"), "utf8"))
      .trim()
      .split(/\r?\n/);
    const headers = refLines[0].split(",");
    const refMap = new Map();
    for (const line of refLines.slice(1)) {
      const parts = line.split(",");
      const obj = {};
      headers.forEach((h, i) => { obj[h] = parts[i]; });
      refMap.set(`${obj.parcel}|${obj.feature_type}|${obj.feature}`, Number(obj.value));
    }
    assert.equal(feats.rows.length, 1890);
    for (const r of feats.rows) {
      const expected = refMap.get(`${r.parcel}|${r.feature_type}|${r.feature}`);
      const rel = Math.abs(expected) > 1e-12 ? Math.abs(r.value - expected) / Math.abs(expected) : Math.abs(r.value - expected);
      assert.ok(rel <= 1e-10, `${r.parcel} ${r.feature_type} ${r.feature}: got ${r.value}, ref ${expected}, rel ${rel}`);
    }
  });
}
