// @vitest-environment node
/**
 * Unit tests for memory-bounded preprocessing (virtual-padded N4, two-pass
 * connected components, interior-fast-path morphology, and reusable Gaussian
 * smoothing buffers), including high-resolution (~0.5 mm) whole-head grids.
 */
import { describe, expect, it } from "vitest";
import { CpuBackend } from "../engine/cpu";
import type { Dims3 } from "../geometry/volume";
import { readVolume } from "../io/volume";
import { gzip, writeNifti } from "../io/write";
import { runPipeline } from "../pipeline/pipeline";
import { headPhantom } from "../testing/phantom";
import { smoothRecursiveGaussian, type ItkImage } from "./itkImage";
import { ballOffsets, dilateBall, erodeBall, fillHoles, getLargestComponent, getMask } from "./mask";
import { evaluateLattice, n4BiasFieldCorrection, n4Plan, N4_REFERENCE, type N4Options } from "./n4";

/** Naive reference erosion (BoundaryToForeground = true) for exact parity checks. */
function refErodeBall(mask: Uint8Array, [D, H, W]: Dims3, r: number): Uint8Array {
  const offs = ballOffsets(r);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < D; i++)
    for (let j = 0; j < H; j++)
      for (let k = 0; k < W; k++) {
        const p = (i * H + j) * W + k;
        if (!mask[p]) continue;
        let keep = 1;
        for (const [a, b, c] of offs) {
          const ii = i + a, jj = j + b, kk = k + c;
          if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue;
          if (!mask[(ii * H + jj) * W + kk]) {
            keep = 0;
            break;
          }
        }
        out[p] = keep;
      }
  return out;
}

/** Naive reference dilation (outside = background) for exact parity checks. */
function refDilateBall(mask: Uint8Array, [D, H, W]: Dims3, r: number): Uint8Array {
  const offs = ballOffsets(r);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < D; i++)
    for (let j = 0; j < H; j++)
      for (let k = 0; k < W; k++) {
        const p = (i * H + j) * W + k;
        if (!mask[p]) continue;
        for (const [a, b, c] of offs) {
          const ii = i + a, jj = j + b, kk = k + c;
          if (ii < 0 || ii >= D || jj < 0 || jj >= H || kk < 0 || kk >= W) continue;
          out[(ii * H + jj) * W + kk] = 1;
        }
      }
  return out;
}

/** Reference ITK-raster-order 6-connected components for tie-breaking parity checks. */
function refComponents6(mask: Uint8Array, [D, H, W]: Dims3): { labels: Int32Array; sizes: number[] } {
  const labels = new Int32Array(mask.length);
  const sizes = [0];
  const stack: number[] = [];
  for (let k = 0; k < W; k++)
    for (let j = 0; j < H; j++)
      for (let i = 0; i < D; i++) {
        const p = (i * H + j) * W + k;
        if (!mask[p] || labels[p]) continue;
        const l = sizes.length;
        sizes.push(0);
        stack.push(p);
        labels[p] = l;
        while (stack.length) {
          const q = stack.pop()!;
          sizes[l]!++;
          const qi = Math.floor(q / (H * W)), qj = Math.floor(q / W) % H, qk = q % W;
          const nb = [
            qi > 0 ? q - H * W : -1,
            qi < D - 1 ? q + H * W : -1,
            qj > 0 ? q - W : -1,
            qj < H - 1 ? q + W : -1,
            qk > 0 ? q - 1 : -1,
            qk < W - 1 ? q + 1 : -1,
          ];
          for (const n of nb) {
            if (n >= 0 && mask[n] && !labels[n]) {
              labels[n] = l;
              stack.push(n);
            }
          }
        }
      }
  return { labels, sizes };
}

function refFillHoles(mask: Uint8Array, dims: Dims3): Uint8Array {
  const bg = mask.map((v) => (v ? 0 : 1));
  const { labels, sizes } = refComponents6(bg, dims);
  let largest = 0;
  for (let l = 1; l < sizes.length; l++) if (sizes[l]! > (largest ? sizes[largest]! : -1)) largest = l;
  const out = new Uint8Array(mask.length);
  for (let p = 0; p < out.length; p++) out[p] = mask[p] || (labels[p] && labels[p] !== largest) ? 1 : 0;
  return out;
}

describe("n4Plan grid bounds", () => {
  it("accepts sub-millimetre whole-head T1 grids whose virtual padded grid exceeds 512^3", () => {
    // Reproduces the reported 401×751×751 padded grid (~226M virtual voxels, 3.5M shrunk voxels).
    const reported = n4Plan([320, 480, 480], [0.5, 0.5333, 0.5333]);
    expect(reported.padded).toEqual([401, 751, 751]);
    expect(reported.shrunk).toEqual([100, 187, 187]);

    // 0.5 mm isotropic whole-head T1 with FOV > 200 mm on two axes (257M padded, 4.0M shrunk).
    const iso2 = n4Plan([384, 512, 512], [0.5, 0.5, 0.5]);
    expect(iso2.padded).toEqual([401, 801, 801]);
    expect(iso2.shrunk).toEqual([100, 200, 200]);

    // 0.5 mm isotropic whole-head T1 with FOV > 200 mm on all three axes (514M padded, 8.0M shrunk).
    const iso3 = n4Plan([416, 512, 512], [0.5, 0.5, 0.5]);
    expect(iso3.padded).toEqual([801, 801, 801]);
    expect(iso3.shrunk).toEqual([200, 200, 200]);
  });

  it("rejects implausible spacing, shrunk grids, lattices, contraction scratch, singleton shrunk axes, and bad schedules", () => {
    expect(() => n4Plan([2, 2, 2], [0.001, 0.001, 0.001])).toThrow("exceeds the maximum supported size");
    expect(() => n4Plan([2, 2, 2], [1e-40, 1, 1])).toThrow("exceeds the maximum supported size");
    expect(() => n4Plan([2, 2, 2], [1e-50, 1, 1])).toThrow("Invalid voxel spacing");
    expect(() => n4Plan([16, 16, 16], [1000, 1000, 1000])).toThrow("B-spline lattice");
    // Final lattice has 315×315×19 = 1.88M points (< 4M cap), but t2 scratch is 315×315×512 = 50.8M doubles (> 16M cap).
    expect(() => n4Plan([40, 40, 512], [200, 200, 0.5])).toThrow("B-spline lattice");
    // Singleton shrunk axis would divide by (size - 1) = 0 in paramCoord.
    expect(() => n4Plan([2, 8, 8], [200, 200 / 7, 200 / 7])).toThrow("too small to fit a B-spline field");
    expect(() => n4Plan([16, 16, 16], [1, 1, 1], { ...N4_REFERENCE, iterations: [] })).toThrow("Invalid iteration schedule");
    expect(() => n4Plan([16, 16, 16], [1, 1, 1], { ...N4_REFERENCE, iterations: [0, 10] })).toThrow("Invalid iteration schedule");
  });
});

describe("N4 virtual padding and execution options", () => {
  it("matches full padded evaluation bit-for-bit on an anisotropic multi-span volume with asymmetric padding", () => {
    // Odd extra padding on all three axes (lower !== upper) and 2 spans on axis 1;
    // padded dimensions (33, 51, 51) span exact 40/80/40 mm so feeding the padded
    // volume directly to N4 produces zero additional padding (an exact oracle).
    const dims: Dims3 = [26, 34, 30];
    const spacing: [number, number, number] = [1.25, 1.6, 0.8];
    const opts: N4Options = { ...N4_REFERENCE, shrinkFactor: 2, splineDistance: 40, iterations: [6, 6] };
    const plan = n4Plan(dims, spacing, opts);
    expect(plan.lower).toEqual([3, 8, 10]);
    expect(plan.upper).toEqual([4, 9, 11]);
    expect(plan.padded).toEqual([33, 51, 51]);
    expect(plan.ncp).toEqual([4, 5, 4]);

    const img = headPhantom(dims, { seed: 11, bias: true });
    const mask = getMask(img, dims, 1);

    // Run virtual-padded N4.
    const virtualRes = n4BiasFieldCorrection(img, dims, spacing, mask, opts);

    // Explicit padded oracle: pad img and mask to plan.padded, run N4 with zero
    // extra padding, and crop back to dims.
    const P = plan.padded;
    const pImg = new Float32Array(P[0] * P[1] * P[2]);
    const pMask = new Uint8Array(P[0] * P[1] * P[2]);
    for (let i = 0; i < dims[0]; i++)
      for (let j = 0; j < dims[1]; j++)
        for (let k = 0; k < dims[2]; k++) {
          const src = (i * dims[1] + j) * dims[2] + k;
          const dst = ((i + plan.lower[0]) * P[1] + j + plan.lower[1]) * P[2] + k + plan.lower[2];
          pImg[dst] = img[src]!;
          pMask[dst] = mask[src]!;
        }
    const oraclePlan = n4Plan(P, spacing, opts);
    expect(oraclePlan.padded).toEqual(P);
    expect(oraclePlan.lower).toEqual([0, 0, 0]);
    const paddedRes = n4BiasFieldCorrection(pImg, P, spacing, pMask, opts);

    expect(virtualRes.iterations).toEqual(paddedRes.iterations);
    for (let i = 0; i < dims[0]; i++)
      for (let j = 0; j < dims[1]; j++)
        for (let k = 0; k < dims[2]; k++) {
          const p = (i * dims[1] + j) * dims[2] + k;
          const q = ((i + plan.lower[0]) * P[1] + j + plan.lower[1]) * P[2] + k + plan.lower[2];
          expect(Object.is(virtualRes.bias[p], paddedRes.bias[q])).toBe(true);
          expect(Object.is(virtualRes.corrected[p], paddedRes.corrected[q])).toBe(true);
        }

    // Verify inPlace + computeBias=false produces bit-identical corrected values without allocating bias.
    const inPlaceImg = img.slice();
    const inPlaceRes = n4BiasFieldCorrection(inPlaceImg, dims, spacing, mask, opts, undefined, { inPlace: true, computeBias: false });
    expect(inPlaceRes.corrected).toBe(inPlaceImg);
    expect(inPlaceRes.bias.length).toBe(0);
    expect(inPlaceRes.iterations).toEqual(virtualRes.iterations);
    for (let p = 0; p < img.length; p++) {
      expect(Object.is(inPlaceRes.corrected[p], virtualRes.corrected[p])).toBe(true);
    }

    // Verify out-of-place with computeBias=false leaves input untouched and matches corrected bit-for-bit.
    const snapshot = img.slice();
    const noBiasRes = n4BiasFieldCorrection(img, dims, spacing, mask, opts, undefined, { inPlace: false, computeBias: false });
    expect(noBiasRes.bias.length).toBe(0);
    expect(img).toEqual(snapshot);
    for (let p = 0; p < img.length; p++) {
      expect(Object.is(noBiasRes.corrected[p], virtualRes.corrected[p])).toBe(true);
    }
  });

  it("matches direct full-grid B-spline contraction bit-for-bit in evaluateLattice", () => {
    const n: Dims3 = [5, 6, 4];
    const data = Float64Array.from({ length: n[0] * n[1] * n[2] }, (_, i) => Math.sin(i * 0.37));
    const grid: Dims3 = [11, 13, 9];
    const spacing: [number, number, number] = [1.2, 0.8, 1.5];
    const out = evaluateLattice({ n, data }, grid, spacing);

    // Independent reference using full t2 + full t1 tensors (the original implementation).
    const bspline3 = (u: number) => {
      const a = Math.abs(u);
      if (a < 1) return (4 - 6 * a * a + 3 * a * a * a) / 6;
      if (a < 2) return ((2 - a) * (2 - a) * (2 - a)) / 6;
      return 0;
    };
    const weights = (size: number, spans: number, sp: number) => {
      const start = new Int32Array(size);
      const w = new Float64Array(size * 4);
      const eps = (spans / ((size - 1) * sp)) * sp * 1e-3;
      for (let t = 0; t < size; t++) {
        let u = (spans * t) / (size - 1);
        if (Math.abs(u - spans) <= eps) u = spans - eps;
        if (u < 0 && Math.abs(u) <= eps) u = 0;
        const s = Math.floor(u);
        start[t] = s;
        for (let q = 0; q < 4; q++) w[4 * t + q] = bspline3(u - (s + q) + 1);
      }
      return { start, w };
    };
    const [n0, n1, n2] = n;
    const [G0, G1, G2] = grid;
    const a0 = weights(G0, n0 - 3, spacing[0]);
    const a1 = weights(G1, n1 - 3, spacing[1]);
    const a2 = weights(G2, n2 - 3, spacing[2]);
    const t2 = new Float64Array(n0 * n1 * G2);
    for (let c0 = 0; c0 < n0; c0++)
      for (let c1 = 0; c1 < n1; c1++)
        for (let g = 0; g < G2; g++) {
          let v = 0;
          for (let q = 0; q < 4; q++) v += data[(c0 * n1 + c1) * n2 + a2.start[g]! + q]! * a2.w[4 * g + q]!;
          t2[(c0 * n1 + c1) * G2 + g] = v;
        }
    const t1 = new Float64Array(n0 * G1 * G2);
    for (let c0 = 0; c0 < n0; c0++)
      for (let g1 = 0; g1 < G1; g1++)
        for (let g2 = 0; g2 < G2; g2++) {
          let v = 0;
          for (let q = 0; q < 4; q++) v += t2[(c0 * n1 + a1.start[g1]! + q) * G2 + g2]! * a1.w[4 * g1 + q]!;
          t1[(c0 * G1 + g1) * G2 + g2] = v;
        }
    const ref = new Float32Array(G0 * G1 * G2);
    for (let g0 = 0; g0 < G0; g0++)
      for (let r = 0; r < G1 * G2; r++) {
        let v = 0;
        for (let q = 0; q < 4; q++) v += t1[(a0.start[g0]! + q) * G1 * G2 + r]! * a0.w[4 * g0 + q]!;
        ref[g0 * G1 * G2 + r] = v;
      }
    for (let i = 0; i < ref.length; i++) {
      expect(Object.is(out[i], ref[i])).toBe(true);
    }

    // Signed-zero parity: an all--0 lattice accumulates from +0 and produces +0 everywhere.
    const negZero = new Float64Array(n[0] * n[1] * n[2]).fill(-0);
    const zOut = evaluateLattice({ n, data: negZero }, grid, spacing);
    for (let i = 0; i < zOut.length; i++) {
      expect(Object.is(zOut[i], 0)).toBe(true);
    }
  });
});

describe("mask morphology and two-pass connected components", () => {
  it("matches naive erosion and dilation across interior and boundary voxels", () => {
    const dims: Dims3 = [11, 13, 9];
    const mask = new Uint8Array(dims[0] * dims[1] * dims[2]);
    let s = 1234567;
    for (let p = 0; p < mask.length; p++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      mask[p] = (s >>> 28) > 4 ? 1 : 0;
    }
    for (const r of [0, 1, 2]) {
      expect(erodeBall(mask, dims, r)).toEqual(refErodeBall(mask, dims, r));
      expect(dilateBall(mask, dims, r)).toEqual(refDilateBall(mask, dims, r));
    }
  });

  it("matches ITK raster-order tie-breaking in fillHoles and edge cases in getLargestComponent", () => {
    // Two disjoint background components of identical size (8 voxels each) separated by a foreground wall:
    // Component A starts at (i=0, j=0, k=1); Component B starts at (i=1, j=0, k=0).
    // In C order (i, j, k), A appears first; in ITK raster order (k, j, i), B appears first.
    const dims: Dims3 = [5, 5, 5];
    const mask = new Uint8Array(125).fill(1);
    const set = (i: number, j: number, k: number, v: number) => {
      mask[(i * dims[1] + j) * dims[2] + k] = v;
    };
    // Component A: 2×2×2 cube at i∈[0,1], j∈[0,1], k∈[2,3]
    for (let i = 0; i <= 1; i++) for (let j = 0; j <= 1; j++) for (let k = 2; k <= 3; k++) set(i, j, k, 0);
    // Component B: 2×2×2 cube at i∈[3,4], j∈[0,1], k∈[0,1]
    for (let i = 3; i <= 4; i++) for (let j = 0; j <= 1; j++) for (let k = 0; k <= 1; k++) set(i, j, k, 0);

    expect(fillHoles(mask, dims)).toEqual(refFillHoles(mask, dims));
    // All-foreground and all-background edge cases
    expect(fillHoles(new Uint8Array(125).fill(1), dims)).toEqual(new Uint8Array(125).fill(1));
    expect(fillHoles(new Uint8Array(125).fill(0), dims)).toEqual(new Uint8Array(125).fill(0));
    // Nothing survives minSize → ANTs turns everything into 1
    expect(getLargestComponent(new Uint8Array(125).fill(0), dims, 50)).toEqual(new Uint8Array(125).fill(1));
    // Two equal maximal foreground components both survive
    const twoBlobs = new Uint8Array(125);
    twoBlobs[0] = 1;
    twoBlobs[1] = 1;
    twoBlobs[123] = 1;
    twoBlobs[124] = 1;
    expect(getLargestComponent(twoBlobs, dims, 2)).toEqual(twoBlobs);
  });

  it("grows the union-find label table past 65,536 provisional components without error", () => {
    // 64×64×64 3D checkerboard has 131,072 isolated 1-voxel 6-connected components (> initial 65,536 parent capacity).
    const dims: Dims3 = [64, 64, 64];
    const mask = new Uint8Array(64 * 64 * 64);
    for (let i = 0; i < 64; i++)
      for (let j = 0; j < 64; j++)
        for (let k = 0; k < 64; k++) {
          if (((i + j + k) & 1) === 0) mask[(i * 64 + j) * 64 + k] = 1;
        }
    // Add a single 2-voxel connected component so it is the unique largest component.
    mask[1] = 1; // connects (0,0,0), (0,0,1), (0,0,2), (0,1,1), (1,0,1) -> size 5
    const kept = getLargestComponent(mask, dims, 2);
    let count = 0;
    for (let p = 0; p < kept.length; p++) count += kept[p]!;
    expect(count).toBe(5);
    expect(kept[0]).toBe(1);
    expect(kept[1]).toBe(1);
    expect(kept[2]).toBe(1);
    expect(kept[64 + 1]).toBe(1);
    expect(kept[64 * 64 + 1]).toBe(1);
  });
});

describe("smoothRecursiveGaussian buffer reuse", () => {
  it("matches fresh allocation bit-for-bit without mutating the source and rejects invalid overlap or axes", () => {
    const dims: Dims3 = [12, 15, 10];
    const data = headPhantom(dims, { seed: 9 });
    const snapshot = data.slice();
    const img: ItkImage = {
      size: dims,
      spacing: [0.5, 0.5, 0.5],
      origin: [0, 0, 0],
      direction: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      data,
    };
    const dest = new Float32Array(data.length);
    for (const sigma of [3, 2, 1]) {
      const fresh = smoothRecursiveGaussian(img, sigma);
      const reused = smoothRecursiveGaussian(img, sigma, dest);
      expect(reused.data).toBe(dest);
      expect(img.data).toEqual(snapshot);
      for (let i = 0; i < data.length; i++) {
        expect(Object.is(reused.data[i], fresh.data[i])).toBe(true);
      }
    }
    // Partial buffer overlap is rejected.
    const backing = new Float32Array(data.length + 1);
    backing.set(data, 0);
    const srcView = backing.subarray(0, data.length);
    const shiftedView = backing.subarray(1, data.length + 1);
    expect(() => smoothRecursiveGaussian({ ...img, data: srcView }, 2, shiftedView)).toThrow("overlaps input buffer");

    // Invalid later axis fails before writing into an aliased destination.
    const badData = Float32Array.from({ length: 4 * 3 * 4 }, (_, idx) => idx + 1);
    const badSnap = badData.slice();
    expect(() => smoothRecursiveGaussian({ ...img, size: [4, 3, 4], data: badData }, 2, badData)).toThrow("at least 4 voxels");
    expect(badData).toEqual(badSnap);
  });
});

describe("streaming gzip C-order volume decoding", () => {
  it("matches uncompressed non-cubic scaled NIfTI bit-for-bit and rejects truncated gzips without large allocation", async () => {
    const dims: Dims3 = [7, 11, 13];
    const n = dims[0] * dims[1] * dims[2];
    const raw = Float32Array.from({ length: n }, (_, p) => ((p * 37) % 251) - 100);
    const affine = new Float64Array([1, 0, 0, -5, 0, 1, 0, -6, 0, 0, 1, -7, 0, 0, 0, 1]);
    const plain = writeNifti(raw, dims, affine);
    // Apply non-trivial scl_slope and scl_inter and verify plain vs gzipped + trailing bytes match bit-for-bit.
    const dv = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
    dv.setFloat32(112, 2.5, true);
    dv.setFloat32(116, -12.25, true);
    const withTrailing = new Uint8Array(plain.length + 70_000);
    withTrailing.set(plain, 0);
    const plainVol = await readVolume(plain);
    const gzVol = await readVolume(await gzip(withTrailing));
    expect(gzVol.dims).toEqual(plainVol.dims);
    for (let p = 0; p < n; p++) {
      expect(Object.is(gzVol.data[p], plainVol.data[p])).toBe(true);
    }

    // Truncated gzip declaring a huge vox_offset (nearly 1 GiB) with 0 voxel bytes fails cleanly without allocating it.
    const headerOnly = plain.slice(0, 352);
    const hdv = new DataView(headerOnly.buffer);
    hdv.setFloat32(108, 1000 * 1024 * 1024, true); // 1000 MiB vox_offset
    const hugeOffsetGz = await gzip(headerOnly);
    await expect(readVolume(hugeOffsetGz)).rejects.toThrow("file is truncated");

    // Truncated gzip mid-payload (after staging threshold is crossed) also fails with "file is truncated".
    const bigDims: Dims3 = [32, 32, 32]; // 128 KiB float32 payload (> 64 KiB stage limit)
    const bigPlain = writeNifti(new Float32Array(32 * 32 * 32), bigDims, affine);
    const midTruncatedGz = await gzip(bigPlain.subarray(0, 352 + 80_000));
    await expect(readVolume(midTruncatedGz)).rejects.toThrow("file is truncated");
  });
});

describe("pipeline input lifetime release", () => {
  it("clears encoded input and template references after decoding when releaseInputs is true", async () => {
    const dims: Dims3 = [16, 16, 16];
    const affine = new Float64Array([1, 0, 0, -8, 0, 1, 0, -8, 0, 0, 1, -8, 0, 0, 0, 1]);
    const input = writeNifti(headPhantom(dims, { seed: 2 }), dims, affine);
    const template = writeNifti(headPhantom(dims, { seed: 3 }), dims, affine);
    const opts = {
      input,
      template,
      segWeights: { has: () => false, get: () => { throw new Error("unused"); } },
      deformWeights: null,
      backend: new CpuBackend(),
      skipDeform: true,
      releaseInputs: true,
      testHooks: {
        segment: (_t1: Float32Array) => {
          // By the time segmentation starts, encoded inputs must already be cleared on the options holder.
          expect(opts.input.byteLength).toBe(0);
          expect(opts.template.byteLength).toBe(0);
          throw new Error("stop-after-preproc");
        },
      },
    };
    await expect(runPipeline(opts)).rejects.toThrow("stop-after-preproc");
    expect(opts.input.byteLength).toBe(0);
    expect(opts.template.byteLength).toBe(0);
  });
});
