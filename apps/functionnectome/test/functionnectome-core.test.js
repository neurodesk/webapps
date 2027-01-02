// Pure offline unit tests for Functionnectome core math, resampling, HDF5 header parser, and pipeline.
// Runs under `node --test test/*.test.js` with zero network access.

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeRegionwiseFunctionnectome,
  flipVolumeX,
  medianFloat32,
  nanToNumFloat32,
} from "../src/functionnectome-core.js";
import {
  buildResampler,
  classifyGridAlignment,
  invertAffine4,
} from "../src/resampling.js";
import { parsePythonHeaderDict } from "../src/h5-prior.js";
import {
  buildRegionSummaryTsv,
  escapeTsvCell,
  runFunctionnectomePipeline,
  writeFloat32Nifti,
} from "../src/pipeline.js";

const IDENTITY_2MM_LAS = [
  [-2, 0, 0, 6],
  [0, 2, 0, -4],
  [0, 0, 2, -4],
  [0, 0, 0, 1],
];

const IDENTITY_2MM_RAS = [
  [2, 0, 0, -6],
  [0, 2, 0, -4],
  [0, 0, 2, -4],
  [0, 0, 0, 1],
];

function makeTinyPrior() {
  // 4 x 4 x 4 grid = 64 voxels
  const dims = [4, 4, 4];
  const nvox = 64;
  const templateMask = new Uint8Array(nvox);
  templateMask.fill(1);
  // Leave voxel 0 outside template
  templateMask[0] = 0;

  // Region A: GM voxels [1, 2, 3] (odd count = 3), projects onto WM voxels [10, 11] with weights [0.8, 0.2]
  // Region B: GM voxels [4, 5, 6, 7] (even count = 4), projects onto WM voxels [10, 12] with weights [0.4, 0.6]
  return {
    name: "Tiny Test Prior",
    shortName: "Tiny",
    dims,
    affine: IDENTITY_2MM_LAS,
    templateMask,
    regions: [
      {
        id: "reg_B",
        label: "Region B",
        maskIndices: Uint32Array.from([4, 5, 6, 7]),
        pmapIndices: Uint32Array.from([10, 12]),
        pmapWeights: Float32Array.from([0.4, 0.6]),
      },
      {
        id: "reg_A",
        label: "Region A",
        maskIndices: Uint32Array.from([1, 2, 3]),
        pmapIndices: Uint32Array.from([10, 11]),
        pmapWeights: Float32Array.from([0.8, 0.2]),
      },
    ],
  };
}

test("medianFloat32 handles odd, even, and single-element buffers in float32", () => {
  assert.equal(medianFloat32(Float32Array.from([9, 1, 5]), 3), 5);
  assert.equal(medianFloat32(Float32Array.from([10, 2, 8, 4]), 4), 6);
  assert.equal(medianFloat32(Float32Array.from([42.5]), 1), 42.5);
  assert.equal(nanToNumFloat32(Number.NaN), 0);
  assert.ok(nanToNumFloat32(Infinity) > 1e38);
  assert.ok(nanToNumFloat32(-Infinity) < -1e38);
});

test("computeRegionwiseFunctionnectome computes exact weighted averages across overlapping parcels and multiple frames", () => {
  const prior = makeTinyPrior();
  const nvox = 64;
  const f0 = new Float32Array(nvox);
  // Region A voxels [1,2,3] -> [10, 30, 20] => median = 20
  f0[1] = 10;
  f0[2] = 30;
  f0[3] = 20;
  // Region B voxels [4,5,6,7] -> [100, 200, 300, 400] => median = 250
  f0[4] = 100;
  f0[5] = 200;
  f0[6] = 300;
  f0[7] = 400;

  const f1 = new Float32Array(nvox);
  // Region A: [NaN, 12, 6] => nan_to_num -> [0, 12, 6] => median = 6
  f1[1] = Number.NaN;
  f1[2] = 12;
  f1[3] = 6;
  // Region B: [2, 4, 6, 8] => median = 5
  f1[4] = 2;
  f1[5] = 4;
  f1[6] = 6;
  f1[7] = 8;

  const frames = [f0, f1];
  const res = computeRegionwiseFunctionnectome({
    getFrame: (t) => frames[t],
    nFrames: 2,
    dims: prior.dims,
    prior,
    maskOutput: true,
  });

  // Voxel 10 has both A (0.8) and B (0.4), S = 1.2
  const expectedF0V10 = Math.fround(
    Math.fround(Math.fround(0.8 * 20) + Math.fround(0.4 * 250)) / Math.fround(Math.fround(0.8) + Math.fround(0.4)),
  );
  const expectedF1V10 = Math.fround(
    Math.fround(Math.fround(0.8 * 6) + Math.fround(0.4 * 5)) / Math.fround(Math.fround(0.8) + Math.fround(0.4)),
  );
  assert.equal(res.outputData[10], expectedF0V10);
  assert.equal(res.outputData[11], Math.fround(Math.fround(Math.fround(0.2) * 20) / Math.fround(0.2))); // only A
  assert.equal(res.outputData[12], Math.fround(Math.fround(Math.fround(0.6) * 250) / Math.fround(0.6))); // only B
  assert.equal(res.outputData[15], 0); // zero-weight S = 0 -> 0 (not NaN)

  assert.equal(res.outputData[nvox + 10], expectedF1V10);
  assert.equal(res.outputData[nvox + 11], 6);
  assert.equal(res.outputData[nvox + 12], 5);
  assert.equal(res.coveredVoxels, 3);
  assert.equal(res.multiParcelVoxels, 1);
});

test("empty region after masking is excluded from both numerator and denominator without biasing values toward 0", () => {
  const prior = makeTinyPrior();
  // Add a third region whose mask lies solely on voxel 0 (outside templateMask)
  prior.regions.push({
    id: "reg_empty",
    label: "Empty Region",
    maskIndices: Uint32Array.from([0]),
    pmapIndices: Uint32Array.from([11]),
    pmapWeights: Float32Array.from([0.9]),
  });

  const frame = new Float32Array(64);
  frame[1] = 50;
  frame[2] = 50;
  frame[3] = 50;
  frame[4] = 10;
  frame[5] = 10;
  frame[6] = 10;
  frame[7] = 10;

  const res = computeRegionwiseFunctionnectome({
    getFrame: () => frame,
    nFrames: 1,
    dims: prior.dims,
    prior,
  });

  assert.deepEqual(res.droppedRegions, ["reg_empty"]);
  // Voxel 11 must still equal 50 (not diluted by reg_empty's 0.9 weight in S!)
  assert.equal(res.outputData[11], 50);
  assert.equal(res.sumPmap[11], Math.fround(0.2));
});

test("left-only signal stays on the left under both LAS and RAS flipLR orientations", () => {
  const dims = [4, 2, 2];
  const nvox = 16;
  const templateMask = new Uint8Array(nvox).fill(1);
  // In LAS, x=3 is left hemisphere (x_mm = -2*3 + 6 = 0, x=0 is +6 right, x=3 is left).
  const prior = {
    name: "Hemisphere Test",
    dims,
    affine: IDENTITY_2MM_LAS,
    templateMask,
    regions: [
      {
        id: "left",
        label: "Left",
        maskIndices: Uint32Array.from([3]), // (x=3, y=0, z=0) in LAS
        pmapIndices: Uint32Array.from([3 + 4]), // (x=3, y=1, z=0) in LAS
        pmapWeights: Float32Array.from([1]),
      },
      {
        id: "right",
        label: "Right",
        maskIndices: Uint32Array.from([0]), // (x=0, y=0, z=0) in LAS
        pmapIndices: Uint32Array.from([0 + 4]), // (x=0, y=1, z=0) in LAS
        pmapWeights: Float32Array.from([1]),
      },
    ],
  };

  // Put signal=100 at LAS x=3 (left). In RAS, that same anatomical side is x=0.
  const lasFrame = new Float32Array(nvox);
  lasFrame[3] = 100;
  const rasFrame = flipVolumeX(lasFrame, dims);
  assert.equal(rasFrame[0], 100);

  const resLas = computeRegionwiseFunctionnectome({
    getFrame: () => lasFrame,
    nFrames: 1,
    dims,
    prior,
    flipLR: false,
  });
  const resRas = computeRegionwiseFunctionnectome({
    getFrame: () => rasFrame,
    nFrames: 1,
    dims,
    prior,
    flipLR: true,
  });

  // LAS output has 100 at x=3, y=1 (index 7) and 0 at x=0, y=1 (index 4).
  assert.equal(resLas.outputData[7], 100);
  assert.equal(resLas.outputData[4], 0);
  // RAS output (flipped back to RAS) has 100 at x=0, y=1 (index 4) and 0 at x=3, y=1 (index 7).
  assert.equal(resRas.outputData[4], 100);
  assert.equal(resRas.outputData[7], 0);
});

test("classifyGridAlignment detects exact, flip-x, integer-offset, and resample-required grids", () => {
  const dims = [91, 109, 91];
  const mniLas = [
    [-2, 0, 0, 90],
    [0, 2, 0, -126],
    [0, 0, 2, -72],
    [0, 0, 0, 1],
  ];
  const mniRas = [
    [2, 0, 0, -90],
    [0, 2, 0, -126],
    [0, 0, 2, -72],
    [0, 0, 0, 1],
  ];
  const spm2mm = [
    [-2, 0, 0, 78],
    [0, 2, 0, -112],
    [0, 0, 2, -70],
    [0, 0, 0, 1],
  ];
  const mni3mm = [
    [-3, 0, 0, 78],
    [0, 3, 0, -112],
    [0, 0, 3, -50],
    [0, 0, 0, 1],
  ];

  assert.equal(classifyGridAlignment(dims, mniLas, dims, mniLas).kind, "exact");
  assert.equal(classifyGridAlignment(dims, mniRas, dims, mniLas).kind, "flip-x");
  const spmAlign = classifyGridAlignment([79, 95, 79], spm2mm, dims, mniLas);
  assert.equal(spmAlign.kind, "integer-offset");
  assert.deepEqual(spmAlign.offset, [-6, -7, -1]);
  assert.equal(classifyGridAlignment([53, 63, 46], mni3mm, dims, mniLas).kind, "resample-required");
});

test("buildResampler performs exact trilinear interpolation and tracks in-FOV mask", () => {
  const inDims = [3, 3, 3];
  const inAffine = [
    [2, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  const priorDims = [5, 5, 5];
  const priorAffine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  // Linear ramp f(x, y, z) = 10*x_mm + 2*y_mm + z_mm
  const inFrame = new Float32Array(27);
  for (let z = 0; z < 3; z++) {
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        inFrame[x + y * 3 + z * 9] = 10 * (2 * x) + 2 * (2 * y) + (2 * z);
      }
    }
  }
  const { fovMask, resampleFrame } = buildResampler(inDims, inAffine, priorDims, priorAffine, { order: 1 });
  const out = resampleFrame(inFrame);
  // At prior voxel (1, 1, 1) -> world (1, 1, 1) mm -> exact linear value 10 + 2 + 1 = 13
  const idx111 = 1 + 1 * 5 + 1 * 25;
  assert.equal(fovMask[idx111], 1);
  assert.ok(Math.abs(out[idx111] - 13) < 1e-5);
  assert.ok(invertAffine4(inAffine) !== null);
});

test("parsePythonHeaderDict extracts affine and dims safely without eval", () => {
  const sample =
    "{'dim': np.array([3, 91, 109, 91, 1, 1, 1, 1], dtype='int16'), " +
    "'srow_x': np.array([-2., 0., 0., 90.], dtype='float32'), " +
    "'srow_y': np.array([0., 2., 0., -126.], dtype='float32'), " +
    "'srow_z': np.array([0., 0., 2., -72.], dtype='float32')}";
  const parsed = parsePythonHeaderDict(sample);
  assert.deepEqual(parsed.dims, [91, 109, 91]);
  assert.deepEqual(parsed.affine, [
    [-2, 0, 0, 90],
    [0, 2, 0, -126],
    [0, 0, 2, -72],
    [0, 0, 0, 1],
  ]);
});

test("runFunctionnectomePipeline runs end-to-end on NIfTI bytes with RAS WM mask x-flip only and escapes TSV formulas", async () => {
  const prior = makeTinyPrior();
  const data = new Float32Array(64);
  data[1] = 20;
  data[2] = 20;
  data[3] = 20;
  data[4] = 80;
  data[5] = 80;
  data[6] = 80;
  data[7] = 80;

  const boldBuf = writeFloat32Nifti(data, prior.dims, IDENTITY_2MM_LAS);
  // Create a WM mask in RAS that selects ONLY voxel 10 in LAS (x=2, y=2, z=0 => in RAS x=1, y=2, z=0 => idx 9)
  const rasMask = new Float32Array(64);
  rasMask[1 + 2 * 4 + 0 * 16] = 1;
  const maskBuf = writeFloat32Nifti(rasMask, prior.dims, IDENTITY_2MM_RAS);

  const res = await runFunctionnectomePipeline({
    boldBytes: boldBuf,
    boldName: "test_bold.nii",
    prior,
    wmMaskBytes: maskBuf,
    maskOutput: true,
  });

  assert.equal(res.coveredVoxels, 1);
  assert.ok(res.files.functionnectome.buffer.byteLength > 352);
  assert.equal(escapeTsvCell("=cmd|calc"), "'=cmd|calc");
  assert.equal(escapeTsvCell('"+1+1"'), `'"` + `+1+1"`);
  const tsv = buildRegionSummaryTsv(
    {
      activeRegionCount: 1,
      totalRegionCount: 1,
      coveredVoxels: 1,
      multiParcelVoxels: 0,
      zeroCoverageVoxels: 0,
      regionStats: [
        {
          id: "r1",
          label: "=SUM(A1)",
          gmVoxels: 3,
          fovCoverage: 1,
          meanMedianSignal: 20,
          wmVoxels: 0,
          wmMeanProjected: null,
          wmPeakProjected: null,
          status: "no prior coverage",
        },
      ],
    },
    { priorName: "Test", outputGridNote: "4x4x4", escape: true },
  );
  assert.match(tsv, /'=SUM\(A1\)/);
  assert.match(tsv, /no prior coverage/);
});
