import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gzip,
  gunzip,
  invertWarpGreedy,
  isGzip,
  registerAffineGreedy,
  registerGreedy,
  registerMultichannelAffineGreedy,
  registerMultichannelCompositiveGreedy,
  registerMultichannelSvfGreedy,
  registerRigidGreedy,
  registerSvfWithInverseGreedy,
  resliceAffineGreedy,
  resliceChainGreedy,
  resliceGreedy,
} from "../src/index.js";

const created = [];

const api = {
  register_affine_wasm: (_fixed, _moving, _metric, _iterations, imageCenters) => (imageCenters ? "matrix" : "identity-start"),
  register_nmi_svf_wasm: () => Uint8Array.of(7),
  reslice_affine: () => Uint8Array.of(1),
  reslice_warp_affine: (_fixed, _moving, warp) => Uint8Array.of(warp[0], 2),
  reslice_warp_affine_options: (_fixed, _moving, warp, _matrix, preceding, nearest, fill) => Uint8Array.of(warp[0], preceding ? 1 : 0, nearest ? 1 : 0, fill),
  reslice_warp_affine_interpolated: (_fixed, _moving, warp, _matrix, preceding, interpolation, fill) => `${warp[0]}:${preceding}:${interpolation}:${fill}`,
  reslice_affine_options: (_fixed, _moving, _matrix, nearest, fill) => Uint8Array.of(nearest ? 1 : 0, fill),
  reslice_affine_interpolated: (_fixed, _moving, _matrix, interpolation, fill) => `${interpolation}:${fill}`,
  register_affine_masked_wasm: (_fixed, _moving, mask, metric, iterations, imageCenters, initial) => `affine ${mask} ${metric} ${iterations} ${imageCenters} ${initial}`,
  register_rigid_masked_wasm: (_fixed, _moving, mask, metric, iterations, imageCenters, initial) => `rigid ${mask} ${metric} ${iterations} ${imageCenters} ${initial}`,
  register_svf_with_inverse_wasm: (_fixed, _moving, mask, movingMask, matrix, metric, iterations, precision) => {
    const result = {
      forward: Uint8Array.of(mask ? 1 : 0, movingMask ? 1 : 0),
      inverse: Uint8Array.of(matrix ? 1 : 0, Math.round(precision * 10)),
      freed: false,
      free() {
        this.freed = true;
      },
      metric,
      iterations,
    };
    created.push(result);
    return result;
  },
  invert_warp_wasm: (warp, precision) => Uint8Array.of(warp[0], Math.round(precision * 10)),
  RegistrationChannels: class {
    constructor() {
      this.channels = [];
      this.fixedMask = null;
      this.movingMask = null;
      this.freed = false;
      created.push(this);
    }
    add_channel(weight, fixed, moving) {
      this.channels.push([weight, fixed[0], moving[0]]);
    }
    set_fixed_mask(mask) {
      this.fixedMask = mask[0];
    }
    set_moving_mask(mask) {
      this.movingMask = mask[0];
    }
    set_restrict_deformation(weights) {
      this.restrict = [...weights];
    }
    register_affine(dof, metric, iterations, imageCenters, initial) {
      return `mc-aff:${dof}:${metric}:${iterations}:${imageCenters}:${initial}:${this.fixedMask}:${this.movingMask}:${this.channels.length}`;
    }
    register_svf(metric, iterations, matrix, precision) {
      const result = {
        forward: Uint8Array.of(this.channels.length, this.fixedMask ?? 0, this.movingMask ?? 0),
        inverse: Uint8Array.of(matrix ? 1 : 0, Math.round(precision * 10)),
        freed: false,
        free() {
          this.freed = true;
        },
        metric,
        iterations,
      };
      created.push(result);
      return result;
    }
    register_compositive(metric, iterations, matrix, precision) {
      const result = {
        forward: Uint8Array.of(this.channels.length, this.fixedMask ?? 0, this.movingMask ?? 0, 1),
        inverse: Uint8Array.of(matrix ? 1 : 0, Math.round(precision * 10), 1),
        freed: false,
        free() {
          this.freed = true;
        },
        metric,
        iterations,
      };
      created.push(result);
      return result;
    }
    free() {
      this.freed = true;
    }
  },
  ResliceChain: class {
    constructor() {
      this.steps = [];
      this.freed = false;
      created.push(this);
    }
    add_affine(matrix, invert) {
      this.steps.push(`aff:${matrix}:${invert}`);
    }
    add_warp(warp, invert) {
      this.steps.push(`warp:${warp[0]}:${invert}`);
    }
    reslice(_fixed, _moving, interpolation, fill) {
      return `${this.steps.join("|")}|${interpolation}|${fill}`;
    }
    free() {
      this.freed = true;
    }
  },
};

test("affine registration returns the resliced image and matrix", () => {
  const result = registerGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2) });
  assert.deepEqual(result.image, Uint8Array.of(1));
  assert.equal(result.matrix, "matrix");
  assert.equal(result.warp, null);
});

test("deformable registration returns its warp", () => {
  const result = registerGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2), mode: "deformable" });
  assert.deepEqual(result.image, Uint8Array.of(7, 2));
  assert.deepEqual(result.warp, Uint8Array.of(7));
});

test("registration transforms can be reused for scalar and lesion reslicing", () => {
  assert.equal(registerAffineGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2) }), "matrix");
  const registration = { matrix: "matrix", warp: Uint8Array.of(7) };
  assert.deepEqual(resliceGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2), registration, precedingMatrix: "path", interpolation: "nearest", fill: -2 }), Uint8Array.of(7, 1, 1, 254));
  assert.deepEqual(resliceAffineGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2), matrix: "path", fill: 3 }), Uint8Array.of(0, 3));
  assert.equal(resliceGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2), registration, interpolation: "bspline 4", fill: 0 }), "7:null:BSPLINE 4:0");
  assert.equal(resliceAffineGreedy({ api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2), matrix: "m", interpolation: { type: "gaussian", sigma: 1, alpha: 2 }, fill: -1 }), "GAUSSIAN 1 2:-1");
});

test("multichannel registration, inverse warps, and transform chains forward options", () => {
  const channels = [
    { weight: 1, fixed: Uint8Array.of(1), moving: Uint8Array.of(2) },
    { weight: 2, fixed: Uint8Array.of(3), moving: Uint8Array.of(4) },
  ];
  assert.equal(
    registerMultichannelAffineGreedy({
      api,
      channels,
      fixedMask: Uint8Array.of(9),
      movingMask: Uint8Array.of(8),
      metric: "NCC 4x4x4",
      iterations: "20x10x5",
    }),
    "mc-aff:12:NCC 4x4x4:20x10x5:false:null:9:8:2",
  );
  const svf = registerMultichannelSvfGreedy({
    api,
    channels,
    fixedMask: Uint8Array.of(9),
    movingMask: Uint8Array.of(8),
    matrix: "aff",
    warpPrecision: 0,
  });
  assert.deepEqual(svf.warp, Uint8Array.of(2, 9, 8));
  assert.deepEqual(svf.inverseWarp, Uint8Array.of(1, 0));

  const comp = registerMultichannelCompositiveGreedy({
    api,
    channels,
    fixedMask: Uint8Array.of(9),
    movingMask: Uint8Array.of(8),
    matrix: "aff",
    warpPrecision: 0,
  });
  assert.deepEqual(comp.warp, Uint8Array.of(2, 9, 8, 1));
  assert.deepEqual(comp.inverseWarp, Uint8Array.of(1, 0, 1));

  const single = registerSvfWithInverseGreedy({
    api,
    fixed: Uint8Array.of(1),
    moving: Uint8Array.of(2),
    mask: Uint8Array.of(9),
    movingMask: Uint8Array.of(8),
    matrix: "aff",
    warpPrecision: 0,
  });
  assert.deepEqual(single.warp, Uint8Array.of(1, 1));
  assert.deepEqual(single.inverseWarp, Uint8Array.of(1, 0));

  assert.deepEqual(invertWarpGreedy({ api, warp: Uint8Array.of(5), warpPrecision: 0 }), Uint8Array.of(5, 0));

  assert.equal(
    resliceChainGreedy({
      api,
      fixed: Uint8Array.of(1),
      moving: Uint8Array.of(2),
      transforms: [{ affine: "m", invert: true }, { warp: Uint8Array.of(7) }],
      interpolation: "bspline 4",
      fill: 0,
    }),
    "aff:m:true|warp:7:false|BSPLINE 4|0",
  );
  assert.equal(created.length, 7);
  assert.ok(created.every((instance) => instance.freed), "every WASM handle must be freed");
});

test("multichannel SVF passes deformation restriction weights only when given", () => {
  const channels = [{ fixed: Uint8Array.of(1), moving: Uint8Array.of(2) }];
  const lastSession = () => created.findLast((item) => item instanceof api.RegistrationChannels);
  registerMultichannelSvfGreedy({ api, channels });
  assert.equal(lastSession().restrict, undefined);
  registerMultichannelSvfGreedy({ api, channels, restrictDeformation: [0.1, 1, 0.1] });
  assert.deepEqual(lastSession().restrict, [0.1, 1, 0.1]);
  for (const restrictDeformation of [[0, 0, 0], [1, 1], [1, -1, 1], [NaN, 1, 1], [1e300, 1, 1], [1e-50, 0, 0], { length: 3 }]) {
    assert.throws(() => registerMultichannelSvfGreedy({ api, channels, restrictDeformation }), /restrictDeformation/);
  }
});

test("linear registrations start from an initial matrix when one is given", () => {
  const images = { api, fixed: Uint8Array.of(1), moving: Uint8Array.of(2) };
  assert.equal(registerAffineGreedy({ ...images, iterations: "10x0x0", initial: "start" }), "affine null NMI 10x0x0 false start");
  assert.equal(registerRigidGreedy(images), "rigid null NMI 100x50x10 false null");
  assert.equal(registerRigidGreedy({ ...images, initial: "start" }), "rigid null NMI 100x50x10 false start");
});

test("gzip helpers round trip bytes", async () => {
  const source = new TextEncoder().encode("greedy");
  const compressed = await gzip(source);
  assert.ok(isGzip(compressed));
  assert.deepEqual(await gunzip(compressed), source);
});
