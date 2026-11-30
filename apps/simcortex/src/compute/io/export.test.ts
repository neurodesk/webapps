// @vitest-environment node
import { expect, it } from "vitest";
import { applyMat4, mat4Inv, mat4Mul } from "../pipeline/stages";
import type { PipelineResult, SurfaceSet } from "../pipeline/pipeline";
import { packageResult } from "./package";
import { readVolume } from "./volume";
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
});
