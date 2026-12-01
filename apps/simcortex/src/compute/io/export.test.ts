// @vitest-environment node
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { CpuBackend } from "../engine/cpu";
import { applyMat4, mat4Inv, mat4Mul } from "../pipeline/stages";
import { runPipeline, type PipelineResult, type SurfaceSet } from "../pipeline/pipeline";
import { getMask } from "../preproc/mask";
import { n4BiasFieldCorrection } from "../preproc/n4";
import { headPhantom } from "../testing/phantom";
import { packageResult } from "./package";
import { inspectVolumeHeader, readVolume, VolumeFormatError } from "./volume";
import { gzip, writeNifti } from "./write";

const dims = [2, 2, 2] as const;
const affine = new Float64Array([-1, 0, 0, 9, 0, 1, 0, -5, 0, 0, 1, 3, 0, 0, 0, 1]);
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

it("reads plain and gzip NIfTI without changing voxel order or scanner coordinates", async () => {
  const voxels = Float32Array.of(1, 4, 2, 5, 3, 6, 7, 8);
  const plain = writeNifti(voxels, [...dims], affine);
  for (const bytes of [plain, await gzip(plain)]) {
    const volume = await readVolume(bytes);
    expect(volume.data).toEqual(voxels);
    expect(volume.affine).toEqual(affine);
    expect(volume.dims).toEqual(dims);
  }
  await expect(readVolume(plain.subarray(0, 355))).rejects.toThrow();
  await expect(readVolume(new Uint8Array(13))).rejects.toThrow("not a NIfTI");
});

it("reads NIfTI-2 and big-endian MGZ in native coordinates", async () => {
  const nifti = new Uint8Array(544 + 32);
  const header = new DataView(nifti.buffer);
  header.setInt32(0, 540, true);
  nifti.set([110, 43, 50, 0, 13, 10, 26, 10], 4);
  header.setInt16(12, 16, true);
  header.setInt16(14, 32, true);
  [3, 2, 2, 2, 1, 1, 1, 1].forEach((value, i) => header.setBigInt64(16 + 8 * i, BigInt(value), true));
  [1, 1, 1, 1].forEach((value, i) => header.setFloat64(104 + 8 * i, value, true));
  header.setBigInt64(168, 544n, true);
  header.setInt32(348, 1, true);
  affine.slice(0, 12).forEach((value, i) => header.setFloat64(400 + 8 * i, value, true));
  const mgh = new Uint8Array(284 + 32);
  const mghHeader = new DataView(mgh.buffer);
  [1, 2, 2, 2, 1, 3].forEach((value, i) => mghHeader.setInt32(i * 4, value));
  mghHeader.setInt16(28, 1);
  [1, 1, 1, -1, 0, 0, 0, 1, 0, 0, 0, 1, 8, -4, 4]
    .forEach((value, i) => mghHeader.setFloat32(30 + 4 * i, value));
  [1, 2, 3, 4, 5, 6, 7, 8].forEach((value, i) => {
    header.setFloat32(544 + i * 4, value, true);
    mghHeader.setFloat32(284 + i * 4, value);
  });
  for (const [expected, bytes] of [["nifti2", nifti], ["mgh", await gzip(mgh)]] as const) {
    const result = await readVolume(bytes);
    expect(result.format).toBe(expected);
    expect(Array.from(result.affine, value => value || 0)).toEqual(Array.from(affine));
    expect(result.data).toEqual(Float32Array.of(1, 5, 3, 7, 2, 6, 4, 8));
  }
  mghHeader.setInt32(16, 2);
  await expect(readVolume(mgh)).rejects.toThrow("multi-frame");
});

it("packages all four primary surfaces in each space with matching connectivity and transforms", async () => {
  const names = ["lh_white", "lh_pial", "rh_white", "rh_pial"] as const;
  const mniToNative = new Float64Array([0, -1, 0, 3, 1, 0, 0, 4, 0, 0, 1, -3, 0, 0, 0, 1]);
  const nativeToMni = mat4Inv(mniToNative);
  expect([...mat4Mul(mniToNative, nativeToMni)]).toEqual(identity);
  const faces = Int32Array.of(0, 1, 2);
  const mni = Object.fromEntries(names.map((name, i) => [name, {
    verts: Float32Array.of(i, 0, 0, i + 1, 0, 0, i, 1, 0), faces,
  }])) as unknown as SurfaceSet;
  const native = Object.fromEntries(names.map(name => [name, {
    verts: Float32Array.from(applyMat4(mniToNative, mni[name].verts)), faces,
  }])) as unknown as SurfaceSet;
  const result: PipelineResult = {
    mni: { dims: [...dims], affine },
    t1Mni: Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    seg9: Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 8),
    ribbonProb: Float32Array.of(0, 0.25, 0, 0.75, 1, 0, 0, 0),
    surfaces: { mni, native },
    transforms: { mniToNative, nativeToMni },
    surfaceKind: "deformed",
    timings: {},
    initsurf: { wmLevel: 0, pialLevel: 0, status: "ok", collisions: {} },
  };
  const inputBytes = writeNifti(result.t1Mni, [...dims], affine);
  const updates: number[] = [];
  const files = await packageResult(result, {
    mode: "full", backend: "synthetic export test", appVersion: "test",
    inputFilename: "synthetic.nii", inputBytes, assetHashes: {},
  }, value => updates.push(value));
  const byKey = Object.fromEntries(files.map(file => [file.key, file]));
  expect(files).toHaveLength(20);
  expect(updates).toEqual([...updates].sort((a, b) => a - b));
  expect(updates.at(-1)).toBeLessThan(1);
  expect((await readVolume(byKey.seg9.data)).data).toEqual(Float32Array.from(result.seg9));
  for (const name of names) {
    for (const [suffix, space, meshes] of [["mni", "MNI152", mni], ["native", "native", native]] as const) {
      const file = byKey[`${name}_${suffix}`];
      expect(file.space).toBe(space);
      expect(file.postprocessed).toBe(false);
      expect(file.filename).toContain("desc-deform");
      const header = Buffer.from(file.data).indexOf("end_header\n") + "end_header\n".length;
      const binary = new DataView(file.data.buffer, file.data.byteOffset + header);
      expect(Array.from({ length: 9 }, (_, i) => binary.getFloat32(i * 4, true))).toEqual([...meshes[name].verts]);
      expect(binary.getUint8(36)).toBe(3);
      expect([37, 41, 45].map(offset => binary.getInt32(offset, true))).toEqual([...faces]);
    }
    expect([...applyMat4(nativeToMni, native[name].verts)]).toEqual([...mni[name].verts]);
  }
  expect(byKey.lh_white_mni_largest.postprocessed).toBe(true);
  expect(new TextDecoder().decode(byKey.xfm_native_to_mni.data).trim().split(/\s+/).map(Number)).toEqual([...nativeToMni]);
  expect(Buffer.from(byKey.archive.data).includes("README.txt")).toBe(true);
  expect(Buffer.from(byKey.archive.data).includes(byKey.lh_white_mni.filename)).toBe(true);
  for (const key of ["t1w_mni", "seg9", "ribbon_prob"] as const) {
    const raw = gunzipSync(byKey[key].data);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    expect(dv.getInt16(252, true)).toBe(4);
    expect(dv.getInt16(254, true)).toBe(4);
  }
  const gzWithPlainName = await packageResult(result, {
    mode: "full", backend: "synthetic export test", appVersion: "test",
    inputFilename: "synthetic.nii", inputBytes: await gzip(inputBytes), assetHashes: {},
  });
  expect(gzWithPlainName.find(f => f.key === "t1w_native")?.filename).toBe("sub-anon_ses-01_T1w.nii.gz");
});

it("converts NIfTI-1 and NIfTI-2 spatial units to millimetres and validates spacing", async () => {
  const voxels = Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const mmBytes = writeNifti(voxels, [...dims], affine);
  const meterBytes = mmBytes.slice();
  const mdv = new DataView(meterBytes.buffer);
  mdv.setUint8(123, 1); // metres
  for (let i = 0; i < 3; i++) mdv.setFloat32(80 + 4 * i, 0.001, true);
  mdv.setFloat32(268, affine[3] / 1000, true);
  mdv.setFloat32(272, affine[7] / 1000, true);
  mdv.setFloat32(276, affine[11] / 1000, true);
  for (let i = 0; i < 12; i++) mdv.setFloat32(280 + 4 * i, affine[i] / 1000, true);

  const mmVol = await readVolume(mmBytes);
  const meterVol = await readVolume(meterBytes);
  for (let i = 0; i < 3; i++) expect(meterVol.itk.spacing[i]).toBeCloseTo(mmVol.itk.spacing[i], 5);
  for (let i = 0; i < 16; i++) expect(meterVol.affine[i]).toBeCloseTo(mmVol.affine[i], 4);

  const badUnits = mmBytes.slice();
  new DataView(badUnits.buffer).setUint8(123, 4);
  await expect(readVolume(badUnits)).rejects.toThrow(VolumeFormatError);

  const zeroSpacing = mmBytes.slice();
  new DataView(zeroSpacing.buffer).setFloat32(80, 0, true);
  await expect(readVolume(zeroSpacing)).rejects.toThrow("invalid voxel spacing");

  // NIfTI-2 in metres (xyzt_units at offset 500)
  const n2 = new Uint8Array(544 + 32);
  const n2v = new DataView(n2.buffer);
  n2v.setInt32(0, 540, true);
  n2.set([110, 43, 50, 0, 13, 10, 26, 10], 4);
  n2v.setInt16(12, 16, true);
  n2v.setInt16(14, 32, true);
  [3, 2, 2, 2, 1, 1, 1, 1].forEach((value, i) => n2v.setBigInt64(16 + 8 * i, BigInt(value), true));
  [1, 0.001, 0.001, 0.001].forEach((value, i) => n2v.setFloat64(104 + 8 * i, value, true));
  n2v.setBigInt64(168, 544n, true);
  n2v.setInt32(348, 1, true);
  n2v.setInt32(500, 1, true);
  affine.slice(0, 12).forEach((value, i) => n2v.setFloat64(400 + 8 * i, value / 1000, true));
  const n2Vol = await readVolume(n2);
  for (let i = 0; i < 3; i++) expect(n2Vol.itk.spacing[i]).toBeCloseTo(1, 6);
  for (let i = 0; i < 16; i++) expect(n2Vol.affine[i]).toBeCloseTo(affine[i], 6);
});

it("rejects multi-component 5D NIfTIs, malformed offsets, negative MGH dims, and sanitizes non-finite voxels", async () => {
  const base = writeNifti(new Float32Array(16), [2, 2, 2], affine);
  const fiveD = new Uint8Array(352 + 16 * 4);
  fiveD.set(base.subarray(0, 352), 0);
  const dv5 = new DataView(fiveD.buffer);
  dv5.setInt16(40, 5, true);
  dv5.setInt16(48, 1, true);
  dv5.setInt16(50, 2, true);
  await expect(readVolume(fiveD)).rejects.toThrow("multi-volume or multi-component");
  await expect(inspectVolumeHeader(fiveD)).rejects.toThrow("multi-volume or multi-component");

  const nanOffset = base.slice();
  new DataView(nanOffset.buffer).setFloat32(108, Number.NaN, true);
  await expect(readVolume(nanOffset)).rejects.toThrow("invalid voxel offset");

  const negMgh = new Uint8Array(284 + 32);
  const mv = new DataView(negMgh.buffer);
  [1, -2, -2, 2, 1, 3].forEach((value, i) => mv.setInt32(i * 4, value));
  await expect(readVolume(negMgh)).rejects.toThrow("invalid or too large MGH");

  const withNaN = writeNifti(Float32Array.of(Number.NaN, Number.POSITIVE_INFINITY, 10, 20, 30, 40, 50, 60), [2, 2, 2], affine);
  const clean = await readVolume(withNaN);
  expect(clean.data.every(Number.isFinite)).toBe(true);
  const mask = getMask(clean.data, clean.dims, 0);
  expect(mask.some(v => v === 1)).toBe(true);
});

it("bounds gzip decompression and rejects implausible N4 padding grids before allocation", async () => {
  // Valid header for a 64x64x64 float32 volume (1 MiB) compressed tightly with zeros.
  const huge = writeNifti(new Float32Array(64 * 64 * 64), [64, 64, 64], affine);
  const gz = await gzip(huge);
  expect(gz.length).toBeLessThan(8192);
  // Header-only inspection succeeds without materializing the payload.
  const hdr = await inspectVolumeHeader(gz);
  expect(hdr.dims).toEqual([64, 64, 64]);
  // Full read stops at the decoded byte ceiling.
  await expect(readVolume(gz, 512 * 512 * 512, 65536)).rejects.toThrow("maximum allowed decoded size");

  // N4 refuses absurdly tiny voxel spacing before allocating a multi-gigabyte padded grid.
  expect(() => n4BiasFieldCorrection(new Float32Array(8), [2, 2, 2], [0.001, 0.001, 0.001], new Uint8Array(8).fill(1)))
    .toThrow("exceeds the maximum supported size");
  // N4 also bounds the B-spline lattice through the final refinement level even when padded voxels are tiny.
  expect(() => n4BiasFieldCorrection(new Float32Array(16 ** 3), [16, 16, 16], [1000, 1000, 1000], new Uint8Array(16 ** 3).fill(1)))
    .toThrow("B-spline lattice");

  // Gzipped NIfTI with >64 KiB of trailing bytes still loads cleanly up to its voxel payload.
  const base = writeNifti(new Float32Array(8), [2, 2, 2], affine);
  const trailing = new Uint8Array(base.length + 100 * 1024);
  trailing.set(base, 0);
  const loadedTrailing = await readVolume(await gzip(trailing));
  expect(loadedTrailing.dims).toEqual([2, 2, 2]);

  // Normalized preview for qform_code=2 + sform_code=1 (100 mm apart) writes sform = qform = vol.affine in mm.
  const swapped = base.slice();
  const sdv = new DataView(swapped.buffer);
  sdv.setInt16(252, 2, true);
  sdv.setInt16(254, 1, true);
  sdv.setFloat32(268, affine[3] + 100, true);
  const swappedVol = await readVolume(swapped);
  const normalizedPreview = writeNifti(swappedVol.data, swappedVol.dims, swappedVol.affine);
  const pDv = new DataView(normalizedPreview.buffer);
  expect(pDv.getFloat32(268, true)).toBeCloseTo(affine[3], 5);
  expect(pDv.getFloat32(292, true)).toBeCloseTo(affine[3], 5);
  expect(pDv.getUint8(123)).toBe(10);

  // Missing NIfTI-1 magic is rejected before viewer load.
  const noMagic = base.slice();
  noMagic.fill(0, 344, 348);
  await expect(readVolume(noMagic)).rejects.toThrow("not a NIfTI");

  // Finite primary sform with NaN qform origin (when ITK selects qform) is rejected.
  const nanItk = base.slice();
  const ndv = new DataView(nanItk.buffer);
  ndv.setInt16(252, 1, true);
  ndv.setInt16(254, 2, true);
  ndv.setFloat32(268, Number.NaN, true);
  await expect(readVolume(nanItk)).rejects.toThrow("invalid coordinates");

  // Finite float64 voxel values that overflow float32 are sanitized to 0.
  const f64Bytes = new Uint8Array(352 + 8 * 8);
  f64Bytes.set(base.subarray(0, 352), 0);
  const f64v = new DataView(f64Bytes.buffer);
  f64v.setInt16(70, 64, true);
  f64v.setInt16(72, 64, true);
  f64v.setFloat64(352, 1e300, true);
  for (let i = 1; i < 8; i++) f64v.setFloat64(352 + i * 8, i * 10, true);
  const f64Vol = await readVolume(f64Bytes);
  expect(f64Vol.data.every(Number.isFinite)).toBe(true);
  expect(f64Vol.data[0]).toBe(0);
});

it("aligns native exported surfaces to the input sform frame when valid qform and sform differ", async () => {
  const shape: [number, number, number] = [24, 24, 24];
  const phantom = headPhantom(shape, { seed: 7 });
  const baseAffine = new Float64Array([1, 0, 0, -12, 0, 1, 0, -12, 0, 0, 1, -12, 0, 0, 0, 1]);
  const templateBytes = writeNifti(phantom, shape, baseAffine);
  // Build moving NIfTI with identical voxels, qform_code=1 at offset (-12,-12,-12),
  // and sform_code=2 shifted +20 mm along R (offset (+8,-12,-12)).
  const movingBytes = writeNifti(phantom, shape, baseAffine);
  const dv = new DataView(movingBytes.buffer);
  dv.setInt16(252, 1, true); // qform_code = SCANNER_ANAT (ITK selects qform)
  dv.setInt16(254, 2, true); // sform_code = ALIGNED_ANAT (nibabel/NiiVue selects sform)
  dv.setFloat32(292, -12 + 20, true); // srow_x[3] = +8 mm

  const movingVol = await readVolume(movingBytes);
  expect(movingVol.affine[3]).toBeCloseTo(8, 5);
  expect(movingVol.itk.origin[0]).toBeCloseTo(12, 5); // ITK LPS origin = -(-12)

  // Deterministic synthetic segmentation with left/right WM and cortical ribbon spheres.
  const syntheticSeg = (_t1: Float32Array, [nx, ny, nz]: [number, number, number]) => {
    const seg = new Uint8Array(nx * ny * nz);
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) {
        for (let k = 0; k < nz; k++) {
          const dl = Math.hypot(i - 8, j - 12, k - 12);
          const dr = Math.hypot(i - 16, j - 12, k - 12);
          const idx = (i * ny + j) * nz + k;
          if (dl < 3) seg[idx] = 1;
          else if (dl < 5) seg[idx] = 3;
          else if (dr < 3) seg[idx] = 2;
          else if (dr < 5) seg[idx] = 4;
        }
      }
    }
    return seg;
  };

  const out = await runPipeline({
    input: movingBytes,
    template: templateBytes,
    segWeights: { has: () => false, get: () => { throw new Error("unused"); } },
    deformWeights: null,
    backend: new CpuBackend(),
    skipDeform: true,
    testHooks: { segment: syntheticSeg },
  });

  // Since template and moving share the same voxel grid in ITK space, MNI point (0, 0, 0)
  // corresponds to voxel (12, 12, 12), which sits at (+20, 0, 0) in the moving sform frame.
  const mappedOrigin = applyMat4(out.transforms.mniToNative, Float64Array.of(0, 0, 0));
  expect(mappedOrigin[0]).toBeCloseTo(20, 0);
  expect(mappedOrigin[1]).toBeCloseTo(0, 0);
  expect(mappedOrigin[2]).toBeCloseTo(0, 0);
  // Every native vertex must equal mniToNative * mniVertex.
  const mniVerts = out.surfaces.mni.lh_white.verts;
  const nativeVerts = out.surfaces.native.lh_white.verts;
  const expectedNative = applyMat4(out.transforms.mniToNative, mniVerts);
  for (let i = 0; i < Math.min(30, nativeVerts.length); i++) {
    expect(nativeVerts[i]).toBeCloseTo(expectedNative[i], 4);
  }
});
