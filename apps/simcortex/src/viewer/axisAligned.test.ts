import { describe, expect, it } from "vitest";
import { OBLIQUE_TOLERANCE_DEG, assertPreviewAffine, axisAlignedGrid, invertAffine, obliqueAngleDeg, previewFits, resampleToGrid, type Dims3 } from "./axisAligned";

const rotY = (deg: number, spacing: number[], t: number[]) => {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const R = [[c, 0, s], [0, 1, 0], [-s, 0, c]];
  return Float64Array.from([
    R[0]![0]! * spacing[0]!, R[0]![1]! * spacing[1]!, R[0]![2]! * spacing[2]!, t[0]!,
    R[1]![0]! * spacing[0]!, R[1]![1]! * spacing[1]!, R[1]![2]! * spacing[2]!, t[1]!,
    R[2]![0]! * spacing[0]!, R[2]![1]! * spacing[1]!, R[2]![2]! * spacing[2]!, t[2]!,
    0, 0, 0, 1,
  ]);
};
const apply = (a: ArrayLike<number>, p: number[]) => [0, 1, 2].map((r) => a[4 * r]! * p[0]! + a[4 * r + 1]! * p[1]! + a[4 * r + 2]! * p[2]! + a[4 * r + 3]!);

describe("oblique MRI display grid", () => {
  it("measures obliquity, ignoring axis flips and permutations", () => {
    expect(obliqueAngleDeg([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toBe(0);
    expect(obliqueAngleDeg([-2, 0, 0, 90, 0, 2, 0, -126, 0, 0, 2, -72, 0, 0, 0, 1])).toBe(0);
    expect(obliqueAngleDeg([0, 0, 1, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1])).toBe(0);
    expect(obliqueAngleDeg(rotY(15, [1.25, 1, 1.5], [0, 0, 0]))).toBeCloseTo(15, 6);
    expect(obliqueAngleDeg(rotY(0.01, [1, 1, 1], [0, 0, 0]))).toBeLessThan(OBLIQUE_TOLERANCE_DEG);
  });

  it("inverts affines", () => {
    const a = rotY(20, [1.2, 0.9, 1.5], [3, -4, 5]);
    const p = apply(invertAffine(a), apply(a, [7, 8, 9]));
    expect(p[0]).toBeCloseTo(7, 9);
    expect(p[1]).toBeCloseTo(8, 9);
    expect(p[2]).toBeCloseTo(9, 9);
  });

  it("covers the whole oblique volume with an axis-aligned grid at the finest voxel size", () => {
    const affine = rotY(15, [1.25, 1, 1.5], [10, -20, 30]);
    const dims: Dims3 = [40, 50, 30];
    const grid = axisAlignedGrid(affine, dims, Infinity);
    expect(obliqueAngleDeg(grid.affine)).toBe(0);
    expect(grid.affine[0]).toBeCloseTo(1);
    const lo = apply(grid.affine, [-0.5, -0.5, -0.5]);
    const hi = apply(grid.affine, grid.dims.map((d) => d - 0.5));
    for (const i of [-0.5, 39.5]) for (const j of [-0.5, 49.5]) for (const k of [-0.5, 29.5]) {
      const p = apply(affine, [i, j, k]);
      for (let a = 0; a < 3; a++) {
        expect(p[a]!).toBeGreaterThanOrEqual(lo[a]! - 1e-9);
        expect(p[a]!).toBeLessThanOrEqual(hi[a]! + 1e-9);
      }
    }
    const capped = axisAlignedGrid(affine, dims, 40 * 50 * 30);
    expect(capped.dims[0] * capped.dims[1] * capped.dims[2]).toBeLessThanOrEqual(40 * 50 * 30);
  });

  it("keeps world coordinates: a linear intensity field is reproduced exactly inside the volume", () => {
    const affine = rotY(15, [1.25, 1, 1.5], [10, -20, 30]);
    const dims: Dims3 = [20, 16, 18];
    const field = (p: number[]) => 3 * p[0]! - 2 * p[1]! + 0.5 * p[2]! + 7;
    const data = new Float32Array(dims[0] * dims[1] * dims[2]);
    for (let i = 0; i < dims[0]; i++) for (let j = 0; j < dims[1]; j++) for (let k = 0; k < dims[2]; k++) {
      data[(i * dims[1] + j) * dims[2] + k] = field(apply(affine, [i, j, k]));
    }
    const grid = axisAlignedGrid(affine, dims);
    const out = resampleToGrid(data, dims, affine, grid);
    const toSource = invertAffine(affine);
    let checked = 0;
    for (let i = 0; i < grid.dims[0]; i++) for (let j = 0; j < grid.dims[1]; j++) for (let k = 0; k < grid.dims[2]; k++) {
      const world = apply(grid.affine, [i, j, k]);
      const v = apply(toSource, world);
      if (v.some((x, a) => x < 0 || x > dims[a]! - 1)) continue;
      expect(out[(i * grid.dims[1] + j) * grid.dims[2] + k]).toBeCloseTo(field(world), 2);
      checked++;
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it("returns the data unchanged on the source's own axis-aligned grid", () => {
    const dims: Dims3 = [3, 4, 5];
    const data = Float32Array.from({ length: 60 }, (_, i) => i);
    const affine = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(Array.from(resampleToGrid(data, dims, affine, { affine, dims }))).toEqual(Array.from(data));
  });
});


it("bounds rotated and extremely anisotropic grids before materializing voxels", () => {
  for (const [affine, dims] of [
    [rotY(36, [1, 1, 1000], [10, -20, 30]), [100, 20, 46]],
    [rotY(45, [1, 1, 1], [10, -20, 30]), [1024, 1024, 1024]],
  ] as const) {
    const grid = axisAlignedGrid(affine, [...dims]);
    expect(previewFits(grid.dims)).toBe(true);
    const corner = apply(affine, dims.map(d => d - 0.5));
    const inverse = invertAffine(grid.affine);
    expect(apply(inverse, corner).every((x, i) => x >= -0.500001 && x <= grid.dims[i]! - 0.499999)).toBe(true);
  }
  expect(previewFits([182, 218, 182])).toBe(true);
  expect(previewFits([256, 256, 256])).toBe(true);
  expect(previewFits([257, 256, 256])).toBe(false);
  expect(axisAlignedGrid(rotY(0, [1, 1, 1], [0, 0, 0]), [256, 256, 256]).dims).toEqual([256, 256, 256]);
  expect(previewFits([512, 512, 512])).toBe(false);
  expect(previewFits([32768, 1, 1])).toBe(false);
});

it("rejects unrepresentable or singular geometry and oversized resampling requests", () => {
  expect(() => assertPreviewAffine(rotY(20, [1, 1, 1], [1e40, 0, 0]))).toThrow();
  expect(() => assertPreviewAffine(rotY(20, [1, 0, 1], [0, 0, 0]))).toThrow();
  expect(() => axisAlignedGrid(rotY(20, [1, 1, 1], [NaN, 0, 0]), [4, 6, 8])).toThrow();
  const affine = rotY(0, [1, 1, 1], [0, 0, 0]);
  expect(() => resampleToGrid([1], [1, 1, 1], affine, { affine, dims: [513, 1, 1] })).toThrow();
});
