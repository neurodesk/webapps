import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  classifyStudy,
  combineApPaDwi,
  computeDes,
  fitDiffusionTensor,
  formatMetricsTable,
  itkLpsParamsToRasForward,
  mat4Det3,
  mat4Invert,
  mat4Multiply,
  normalizeStem,
  parseBval,
  parseBvec,
  parseNiftiBuffer,
  parseSlicerTransform,
  polarRotation3x3,
  resampleFseToAcqMatrix,
  resampleVolumeToGrid,
  rotateBvecs,
  runLimbStackPipeline,
  runMuscleTractographyAndMetrics,
  stitchStacks,
  synthesizeDwiFromTensor,
  trackMuscleFibers,
  writeNiftiBuffer,
  writeTck,
  writeTrx,
  writeVtkPolyData,
} from "../src/index.js";
import { buildSyntheticLimbPhantom } from "../validation/generate-phantom.mjs";

function loadPhantomAsItems(files) {
  const sidecars = new Map();
  const bvals = new Map();
  const bvecs = new Map();
  const textDec = new TextDecoder();

  for (const f of files) {
    const stem = normalizeStem(f.name);
    if (f.name.endsWith(".json")) sidecars.set(stem, JSON.parse(textDec.decode(f.bytes)));
    else if (f.name.endsWith(".bval")) bvals.set(stem, parseBval(textDec.decode(f.bytes)));
    else if (f.name.endsWith(".bvec")) bvecs.set(stem, parseBvec(textDec.decode(f.bytes)));
  }

  const items = [];
  for (const f of files) {
    if (!/\.nii(\.gz)?$/i.test(f.name)) continue;
    const stem = normalizeStem(f.name);
    items.push({
      name: f.name,
      volume: parseNiftiBuffer(f.bytes),
      sidecar: sidecars.get(stem) ?? null,
      bval: bvals.get(stem) ?? null,
      bvec: bvecs.get(stem) ?? null,
    });
  }
  return items;
}

test("NIfTI roundtrip preserves dims, LAS/RAS affines, qform/sform, and float32 payloads", () => {
  const affine = new Float64Array([
    -0.75, 0, 0, 99.5,
    0, 0.75, 0, -125.1,
    0, 0, -5.0, 203.376,
    0, 0, 0, 1,
  ]);
  const data = new Float32Array(8 * 6 * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i - 50) * 0.25;
  const buf = writeNiftiBuffer({ dims: [8, 6, 4], affine, data, datatype: "float32", compress: true });
  const parsed = parseNiftiBuffer(buf);

  assert.deepEqual(parsed.dims, [8, 6, 4]);
  assert.equal(parsed.sformCode, 1);
  assert.equal(parsed.qformCode, 1);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(parsed.affine[i] - affine[i]) < 1e-4, `affine[${i}] mismatch`);
  }
  for (let i = 0; i < data.length; i++) {
    assert.ok(Math.abs(parsed.data[i] - data[i]) < 1e-5);
  }
});

test("world-space resampling resolves simultaneous UTE X-flip and Mask negative-Z flip without array flips", () => {
  // Mask in LAS with negative Z (matching Mask3.nii.gz)
  const maskAffine = new Float64Array([
    -1, 0, 0, 7,
    0, 1, 0, 0,
    0, 0, -5, 15,
    0, 0, 0, 1,
  ]);
  const maskData = new Float32Array(8 * 8 * 4);
  // Set a unique asymmetric voxel at RAS (x=5, y=3, z=5) -> mask voxel i=2, j=3, k=2
  maskData[2 * 64 + 3 * 8 + 2] = 1;

  // Target UTE in RAS with positive X and positive Z (matching Tendon_Leg3_e1.nii.gz)
  const uteGrid = {
    dims: [8, 8, 4],
    affine: new Float64Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 5, 0,
      0, 0, 0, 1,
    ]),
  };

  const res = resampleVolumeToGrid({ dims: [8, 8, 4], affine: maskAffine, data: maskData }, uteGrid, {
    interpolation: "nearest",
  });
  // In UTE RAS grid, RAS (5, 3, 5) is voxel (i=5, j=3, k=1)
  assert.equal(res.data[1 * 64 + 3 * 8 + 5], 1);
  let total = 0;
  for (const v of res.data) total += v;
  assert.equal(total, 1, "exactly one voxel must map onto RAS (5,3,5)");
});

test("FSE antialiased downsampling preserves physical FOV center and half-voxel origin shift", () => {
  const affine = new Float64Array([
    -0.5, 0, 0, 31.75,
    0, 0.5, 0, -31.75,
    0, 0, 5.0, 10.0,
    0, 0, 0, 1,
  ]);
  const data = new Float32Array(64 * 64 * 4).fill(100);
  const res = resampleFseToAcqMatrix({ dims: [64, 64, 4], affine, data }, 32);
  assert.deepEqual(res.dims, [32, 32, 4]);
  assert.ok(Math.abs(res.affine[0] - (-1.0)) < 1e-6);
  assert.ok(Math.abs(res.affine[5] - 1.0) < 1e-6);
  // Half-voxel origin shift: 31.75 + (-0.5) * 0.5 = 31.50
  assert.ok(Math.abs(res.affine[3] - 31.5) < 1e-6);
  assert.ok(Math.abs(res.affine[7] - (-31.5)) < 1e-6);
  assert.ok(Math.abs(res.data[0] - 100) < 1e-4);
});

test("polar decomposition extracts pure rotation from sheared affine and rejects reflection", () => {
  const theta = Math.PI / 4;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  // Pure rotation R * anisotropic scale/shear S
  const R = [c, -s, 0, s, c, 0, 0, 0, 1];
  const S = [1.2, 0.15, 0, 0.15, 0.9, 0, 0, 0, 1.05];
  const A = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let col = 0; col < 3; col++) {
      A[r * 3 + col] = R[r * 3] * S[col] + R[r * 3 + 1] * S[3 + col] + R[r * 3 + 2] * S[6 + col];
    }
  }
  const Rrec = polarRotation3x3(A);
  // Verify orthogonality R^T R = I and det = +1
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const dot = Rrec[i] * Rrec[j] + Rrec[3 + i] * Rrec[3 + j] + Rrec[6 + i] * Rrec[6 + j];
      assert.ok(Math.abs(dot - (i === j ? 1 : 0)) < 1e-10);
    }
  }
  assert.throws(() => polarRotation3x3([-1, 0, 0, 0, 1, 0, 0, 0, 1]), /reflection/i);
});

test("ITK Slicer LPS affine transform converts accurately to forward RAS with off-center rotation", () => {
  // Pure 90-deg rotation around Z in LPS about fixed center c=[10, 20, 30] with translation t=[2, -4, 6]
  const params = [0, -1, 0, 1, 0, 0, 0, 0, 1, 2, -4, 6];
  const fixed = [10, 20, 30];
  const fwd = itkLpsParamsToRasForward(params, fixed);
  assert.ok(Math.abs(mat4Det3(fwd) - 1) < 1e-10);

  // Also test text ITK .tfm parser
  const tfm = `#Insight Transform File V1.0
Transform: AffineTransform_double_3_3
Parameters: ${params.join(" ")}
FixedParameters: ${fixed.join(" ")}
`;
  const parsed = parseSlicerTransform(new TextEncoder().encode(tfm), "Transform3.tfm");
  assert.equal(parsed.format, "itk-tfm");
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(parsed.forwardRas[i] - fwd[i]) < 1e-10);
  }
});

test("bvec rotation under 90-degree RAS rotation matches rotated tensor phantom", () => {
  // LAS affine (det < 0)
  const lasAffine = new Float64Array([
    -2, 0, 0, 20,
    0, 2, 0, -20,
    0, 0, 5, 0,
    0, 0, 0, 1,
  ]);
  // 90-degree rotation around +Z in RAS: (x, y, z) -> (-y, x, z)
  const rotZ90 = new Float64Array([
    0, -1, 0, 0,
    1, 0, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  // Start with a vector along +X in RAS: in LAS FSL bvec that is [-1, 0, 0]
  const bvals = [0, 500];
  const bvecs = [[0, -1], [0, 0], [0, 0]];
  const rotated = rotateBvecs(bvecs, bvals, rotZ90, lasAffine, lasAffine);
  // After +90 deg around Z in RAS, +X_ras -> +Y_ras, which in LAS FSL bvec is [0, 1, 0]!
  assert.ok(Math.abs(rotated[0][1]) < 1e-10);
  assert.ok(Math.abs(rotated[1][1] - 1) < 1e-10);
  assert.ok(Math.abs(rotated[2][1]) < 1e-10);
  // b0 stays [0, 0, 0]
  assert.deepEqual([rotated[0][0], rotated[1][0], rotated[2][0]], [0, 0, 0]);
});

test("synthetic 3-stack limb phantom passes classification, stitching, UTE dES, DTI fit/synthesis, tractography, and metrics", async () => {
  const { files, groundTruth } = buildSyntheticLimbPhantom();
  // Deliberately shuffle input order to prove classification never relies on filename order!
  const shuffled = [...files].reverse();
  const items = loadPhantomAsItems(shuffled);
  const study = classifyStudy(items);

  assert.equal(study.bodyPart, "leg");
  assert.equal(study.acqMatrix, 32);
  assert.equal(study.counts.stacks, 3);
  assert.equal(study.counts.fse, 3);
  assert.equal(study.counts.utePairs, 2);
  assert.equal(study.counts.dwiPairs, 3);
  assert.equal(study.counts.bodyMasks, 3);
  assert.equal(study.counts.hasSegmentation, true);

  const reported = [];
  const out = await runLimbStackPipeline(study, {
    onProgress: (value) => reported.push(value),
    blendMode: "linear",
    scaleFseIntensity: true,
    scaleDtiIntensity: true,
    labelScheme: "workshop-leg",
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    jointApPaTensor: true,
    runTractography: true,
    trackScale: 0.05, // 50 tracts GM, 150 tracts SOL
    faCutoff: 0.1,
  });

  // Callers still have outputs to write, so only they can report completion
  assert.ok(reported.length > 0 && Math.max(...reported) < 1, `pipeline reported ${Math.max(...reported)}`);

  // 1. FSE stitched geometry and intensity gain recovery
  assert.deepEqual(out.fseNative.dims, [64, 64, groundTruth.expectedStitchedSlices]);
  assert.deepEqual(out.fseResampled.dims, [32, 32, groundTruth.expectedStitchedSlices]);
  assert.equal(out.fseSeams.length, 2);
  assert.equal(out.fseSeams[0].overlapSlices, 3);
  assert.ok(Math.abs(out.fseSeams[0].gainFactor - groundTruth.expectedSeams[0].gainFactor) < 0.02);
  assert.ok(Math.abs(out.fseSeams[1].gainFactor - groundTruth.expectedSeams[1].gainFactor) < 0.02);
  assert.ok(out.fseSeams[0].correlation > 0.99);

  // 2. UTE dES stitched geometry and tendon dES accuracy
  assert.deepEqual(out.uteDes.dims, [32, 32, groundTruth.expectedUteSlices]);
  // Check peak tendon dES (should be ~0.619)
  let maxDes = -1;
  for (const v of out.uteDes.data) if (v > maxDes) maxDes = v;
  assert.ok(Math.abs(maxDes - groundTruth.expectedTendonDes) < 0.03, `peak dES ${maxDes} vs ${groundTruth.expectedTendonDes}`);

  // 3. Stitched DTI dimensions (2 AP b0 + 2 PA b0 + 12 AP + 6 PA = 22 volumes, 36 slices)
  assert.deepEqual(out.dtiStitched.dims, [24, 24, groundTruth.expectedStitchedSlices, 22]);
  assert.equal(out.dtiBvals.length, 22);
  assert.equal(out.dtiBvecs[0].length, 22);

  // 4. Muscle metrics & deterministic tractography
  assert.equal(out.metrics.length, 2);
  const gm = out.metrics.find((m) => m.code === "GM");
  const sol = out.metrics.find((m) => m.code === "SOL");
  assert.ok(gm && sol);
  assert.ok(Math.abs(gm.meanFA - groundTruth.expectedMuscleFA) < 0.04, `GM FA ${gm.meanFA}`);
  assert.ok(Math.abs(sol.meanFA - groundTruth.expectedMuscleFA) < 0.04, `SOL FA ${sol.meanFA}`);
  assert.ok(Math.abs(gm.meanMD - groundTruth.expectedMuscleMD) < 0.1, `GM MD ${gm.meanMD}`);
  assert.ok(gm.tractCount >= 10, `expected GM tracts, got ${gm.tractCount}`);
  assert.ok(sol.tractCount >= 20, `expected SOL tracts, got ${sol.tractCount}`);

  // Verify TCK, VTK, TRX serialization on real tracked streamlines
  const gmTracts = out.tracts.find((t) => t.roi.code === "GM");
  const tck = writeTck(gmTracts.streamlines, { roi: "GM" });
  assert.ok(new TextDecoder().decode(tck.subarray(0, 14)).startsWith("mrtrix tracks"));
  const vtk = new TextDecoder().decode(writeVtkPolyData(gmTracts.streamlines));
  assert.ok(vtk.includes("DATASET POLYDATA") && vtk.includes(`LINES ${gmTracts.streamlines.length}`));
  const trx = writeTrx(gmTracts.streamlines, out.dtiStitched);
  assert.equal(trx[0], 0x50); // ZIP magic 'PK'
  assert.equal(trx[1], 0x4b);

  // Verify CSV report export
  const csv = formatMetricsTable(out.metrics);
  assert.ok(csv.includes("ROI,Muscle") && csv.includes("GM,Medial Gastrocnemius") && csv.includes("SOL,Soleus"));
});

test("stitchStacks handles gaps and single-slice overlaps without NaN", () => {
  const mkVol = (z0, val) => ({
    dims: [4, 4, 4],
    affine: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, z0, 0, 0, 0, 1]),
    data: new Float32Array(64).fill(val),
  });
  // Gap of 2 slices: stack 1 at z=[30..45], stack 2 at z=[0..15] -> gap at z=20, 25
  const gapRes = stitchStacks([{ volume: mkVol(30, 10) }, { volume: mkVol(0, 20) }]);
  assert.deepEqual(gapRes.volume.dims, [4, 4, 10]);
  assert.equal(gapRes.seams[0].gapSlices, 2);
  assert.equal(gapRes.seams[0].gapMm, 10);
  assert.equal(gapRes.volume.data[4 * 16], 0); // gap slice is zero
  assert.equal(gapRes.coverage.data[4 * 16], 0); // gap coverage is zero

  // Single-slice overlap: stack 1 at z=[15..30], stack 2 at z=[0..15] -> 1 shared slice at z=15
  const singleRes = stitchStacks([{ volume: mkVol(15, 10) }, { volume: mkVol(0, 10) }]);
  assert.deepEqual(singleRes.volume.dims, [4, 4, 7]);
  assert.equal(singleRes.seams[0].overlapSlices, 1);
  assert.ok(Number.isFinite(singleRes.volume.data[3 * 16]));
  assert.ok(Math.abs(singleRes.volume.data[3 * 16] - 10) < 1e-4);

  // Single stack preserves validMask
  const mask = new Uint8Array(64).fill(0);
  mask[0] = 1;
  const onlyRes = stitchStacks([{ volume: mkVol(0, 5), validMask: mask }]);
  assert.ok(onlyRes.validMask instanceof Uint8Array);
  assert.equal(onlyRes.validMask[0], 1);
  assert.equal(onlyRes.validMask[1], 0);

  // Mismatched 4D frame counts throw
  const vol4a = { dims: [2, 2, 2, 3], affine: mkVol(0, 1).affine, data: new Float32Array(24) };
  const vol4b = { dims: [2, 2, 2, 2], affine: mkVol(5, 1).affine, data: new Float32Array(16) };
  assert.throws(() => stitchStacks([{ volume: vol4a }, { volume: vol4b }]), /mismatched frame counts/i);

  // Contained slab (Z=10..15 inside Z=0..25) preserves union origin at Z=0 and Z=0 sample
  const outer = { dims: [2, 2, 6], affine: mkVol(0, 10).affine, data: new Float32Array(24).fill(10) };
  outer.data[0] = 42;
  const inner = { dims: [2, 2, 2], affine: mkVol(10, 10).affine, data: new Float32Array(8).fill(10) };
  const contained = stitchStacks([{ volume: outer }, { volume: inner }], { scaleIntensity: false });
  assert.equal(contained.volume.dims[2], 6);
  assert.equal(contained.volume.affine[11], 0);
  assert.equal(contained.volume.data[0], 42);

  // Fractional Z offset (42.4 mm with dz=5 mm) resamples onto the reference lattice with 0 mm world-Z error
  const lower = { dims: [2, 2, 4], affine: mkVol(0, 100).affine, data: new Float32Array(16).fill(100) };
  const upper = { dims: [2, 2, 4], affine: mkVol(42.4, 100).affine, data: new Float32Array(16).fill(100) };
  const frac = stitchStacks([{ volume: upper }, { volume: lower }], { scaleIntensity: false });
  // Upper slab slice 0 lies on the exact 42.4 mm plane (z = z0 + k * 5), never rounded to 40.0 mm
  const upperK = Math.round((42.4 - frac.volume.affine[11]) / 5);
  assert.ok(Math.abs(frac.volume.affine[11] + upperK * 5 - 42.4) < 1e-6);
  assert.ok(frac.seams[0].resampled === true);
});

test("sheared affine identity rotateBvecs is exact, and 20-deg rotated + descending-Z DTI recover accurate V1", async () => {
  // 1. Identity transform under a sheared affine must leave bvecs invariant
  const sheared = new Float64Array([
    -2, 0.35, 0.1, 10,
    0.2, 2, -0.15, -5,
    0, 0.1, 5, 0,
    0, 0, 0, 1,
  ]);
  const identity = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const bvals = [0, 500, 500];
  const bvecs = [[0, 0.6, 0], [0, 0.8, 0.6], [0, 0, 0.8]];
  const idRot = rotateBvecs(bvecs, bvals, identity, sheared, sheared);
  for (let a = 0; a < 3; a++) {
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(idRot[a][k] - bvecs[a][k]) < 1e-11, `axis ${a} frame ${k}`);
    }
  }

  // 2. Descending-Z (-dz) single-stack DTI with known oblique fibre (0.677, 0.287, 0.677) in RAS
  const { bvecsRasToFsl, bvecsFslToRas, fitDiffusionTensor, synthesizeDwiFromTensor } = await import("../src/dti.js");
  const negZAffine = new Float64Array([
    -2, 0, 0, 12,
    0, 2, 0, -12,
    0, 0, -5, 30, // descending Z!
    0, 0, 0, 1,
  ]);
  const dirsRas = [
    [0, 0, 0],
    [1, 0, 0], [0, 1, 0], [0, 0, 1],
    [0.7071, 0.7071, 0], [0.7071, 0, 0.7071], [0, 0.7071, 0.7071],
    [-0.7071, 0.7071, 0], [-0.7071, 0, 0.7071], [0, -0.7071, 0.7071],
  ];
  const simBvals = dirsRas.map((_, i) => (i === 0 ? 0 : 500));
  const simRasBvecs = [dirsRas.map((d) => d[0]), dirsRas.map((d) => d[1]), dirsRas.map((d) => d[2])];
  const simFslBvecs = bvecsRasToFsl(simRasBvecs, simBvals, negZAffine);

  // Build synthetic tensor aligned with trueRas = [0.677, 0.287, 0.677] (normalized)
  const vLen = Math.hypot(0.677, 0.287, 0.677);
  const trueRas = [0.677 / vLen, 0.287 / vLen, 0.677 / vLen];
  // Express trueRas in negZAffine's FSL basis to generate signals
  const trueFslCols = bvecsRasToFsl([[trueRas[0]], [trueRas[1]], [trueRas[2]]], [500], negZAffine);
  const vf = [trueFslCols[0][0], trueFslCols[1][0], trueFslCols[2][0]];
  const lPar = 2.0e-3;
  const lPerp = 0.7e-3;
  const dxx = lPerp + (lPar - lPerp) * vf[0] * vf[0];
  const dxy = (lPar - lPerp) * vf[0] * vf[1];
  const dxz = (lPar - lPerp) * vf[0] * vf[2];
  const dyy = lPerp + (lPar - lPerp) * vf[1] * vf[1];
  const dyz = (lPar - lPerp) * vf[1] * vf[2];
  const dzz = lPerp + (lPar - lPerp) * vf[2] * vf[2];

  const nx = 6, ny = 6, nz = 6, volSize = nx * ny * nz;
  const tensorData = new Float32Array(volSize * 6);
  const b0Data = new Float32Array(volSize).fill(1000);
  for (let i = 0; i < volSize; i++) {
    tensorData[0 * volSize + i] = dxx;
    tensorData[1 * volSize + i] = dxy;
    tensorData[2 * volSize + i] = dxz;
    tensorData[3 * volSize + i] = dyy;
    tensorData[4 * volSize + i] = dyz;
    tensorData[5 * volSize + i] = dzz;
  }
  const dwiNegZ = synthesizeDwiFromTensor({
    tensorVol: { dims: [nx, ny, nz, 6], affine: negZAffine, data: tensorData },
    b0Vol: { dims: [nx, ny, nz], affine: negZAffine, data: b0Data },
    targetBvals: simBvals,
    targetBvecs: simFslBvecs,
  });

  const studyNegZ = classifyStudy([{ name: "DTI_AP_Leg1.nii.gz", volume: dwiNegZ, bval: simBvals, bvec: simFslBvecs }]);
  const outNegZ = await runLimbStackPipeline(studyNegZ, {
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  const centerIdx = 3 * nx * ny + 3 * nx + 3;
  const recV1Fsl = [
    [outNegZ.tensor.v1.data[0 * volSize + centerIdx]],
    [outNegZ.tensor.v1.data[1 * volSize + centerIdx]],
    [outNegZ.tensor.v1.data[2 * volSize + centerIdx]],
  ];
  const recV1RasCols = bvecsFslToRas(recV1Fsl, [500], outNegZ.dtiStitched.affine);
  const recV1Ras = [recV1RasCols[0][0], recV1RasCols[1][0], recV1RasCols[2][0]];
  const cosAngle = Math.abs(recV1Ras[0] * trueRas[0] + recV1Ras[1] * trueRas[1] + recV1Ras[2] * trueRas[2]);
  assert.ok(cosAngle > 0.999, `Descending-Z V1 recovery mismatch: cos=${cosAngle}, got=${recV1Ras}`);

  // 3. Stack rotated by 20 degrees via Slicer transform must preserve true fibre direction across stitch
  const rad = (20 * Math.PI) / 180;
  const rot20 = new Float64Array([
    Math.cos(rad), -Math.sin(rad), 0, 0,
    Math.sin(rad), Math.cos(rad), 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const posZAffine = new Float64Array([-2, 0, 0, 12, 0, 2, 0, -12, 0, 0, 5, 0, 0, 0, 0, 1]);
  const posZAffine2 = new Float64Array([-2, 0, 0, 12, 0, 2, 0, -12, 0, 0, 5, 15, 0, 0, 0, 1]);
  const fsl1 = bvecsRasToFsl(simRasBvecs, simBvals, posZAffine);
  // Pre-rotate true fibre by -20 deg in stack 2 so after +20 deg Slicer transform it matches trueRas!
  const unrotRas = [
    Math.cos(-rad) * trueRas[0] - Math.sin(-rad) * trueRas[1],
    Math.sin(-rad) * trueRas[0] + Math.cos(-rad) * trueRas[1],
    trueRas[2],
  ];
  const mkDwiForRas = (aff, rasDir) => {
    const fDir = bvecsRasToFsl([[rasDir[0]], [rasDir[1]], [rasDir[2]]], [500], aff);
    const f = [fDir[0][0], fDir[1][0], fDir[2][0]];
    const td = new Float32Array(volSize * 6);
    for (let i = 0; i < volSize; i++) {
      td[0 * volSize + i] = lPerp + (lPar - lPerp) * f[0] * f[0];
      td[1 * volSize + i] = (lPar - lPerp) * f[0] * f[1];
      td[2 * volSize + i] = (lPar - lPerp) * f[0] * f[2];
      td[3 * volSize + i] = lPerp + (lPar - lPerp) * f[1] * f[1];
      td[4 * volSize + i] = (lPar - lPerp) * f[1] * f[2];
      td[5 * volSize + i] = lPerp + (lPar - lPerp) * f[2] * f[2];
    }
    return synthesizeDwiFromTensor({
      tensorVol: { dims: [nx, ny, nz, 6], affine: aff, data: td },
      b0Vol: { dims: [nx, ny, nz], affine: aff, data: b0Data },
      targetBvals: simBvals,
      targetBvecs: bvecsRasToFsl(simRasBvecs, simBvals, aff),
    });
  };
  const dwiS1 = mkDwiForRas(posZAffine, trueRas);
  const dwiS2 = mkDwiForRas(posZAffine2, unrotRas);
  const studyRot = classifyStudy(
    [
      { name: "DTI_AP_Leg1.nii.gz", volume: dwiS1, bval: simBvals, bvec: fsl1 },
      { name: "DTI_AP_Leg2.nii.gz", volume: dwiS2, bval: simBvals, bvec: fsl1 },
    ],
    [{ name: "Leg2.mat", forwardRas: rot20 }],
  );
  const outRot = await runLimbStackPipeline(studyRot, {
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  // Sample inside stack 2's non-overlap superior slices
  const topK = outRot.dtiStitched.dims[2] - 2;
  const stVolSize = nx * ny * outRot.dtiStitched.dims[2];
  const topIdx = topK * nx * ny + 3 * nx + 3;
  const rV1 = bvecsFslToRas(
    [
      [outRot.tensor.v1.data[0 * stVolSize + topIdx]],
      [outRot.tensor.v1.data[1 * stVolSize + topIdx]],
      [outRot.tensor.v1.data[2 * stVolSize + topIdx]],
    ],
    [500],
    outRot.dtiStitched.affine,
  );
  const cosRot = Math.abs(rV1[0][0] * trueRas[0] + rV1[1][0] * trueRas[1] + rV1[2][0] * trueRas[2]);
  assert.ok(cosRot > 0.995, `20-deg rotated stack V1 off: cos=${cosRot}`);
});

test("missing PA polarity in a slab synthesizes consistent common frames with zero NaNs", async () => {
  const { files } = buildSyntheticLimbPhantom();
  const withoutMidPa = files.filter((f) => !f.name.includes("6dir_PA_Leg2"));
  const items = loadPhantomAsItems(withoutMidPa);
  const study = classifyStudy(items);
  const out = await runLimbStackPipeline(study, {
    labelScheme: "workshop-leg",
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  assert.equal(out.dtiStitched.dims[3], 22);
  assert.equal(out.dtiBvals.length, 22);
  for (let i = 0; i < out.dtiStitched.data.length; i++) {
    assert.ok(Number.isFinite(out.dtiStitched.data[i]), `non-finite sample at ${i}`);
  }
  assert.ok(out.warnings.some((w) => /PA polarity missing/i.test(w)));
});

test("UTE computeDes marks out-of-FOV echo-2 voxels invalid rather than dES=1", () => {
  const aff1 = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const aff2 = new Float64Array([1, 0, 0, 3, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); // shifted by +3 mm in X
  const e1 = { dims: [6, 6, 4], affine: aff1, data: new Float32Array(144).fill(200) };
  const e2 = { dims: [6, 6, 4], affine: aff2, data: new Float32Array(144).fill(100) };
  const mask = { dims: [6, 6, 4], affine: aff1, data: new Float32Array(144).fill(1) };
  const out = computeDes({ e1, e2, bodyMask: mask });
  // Voxel i=0 (x=0 mm) is outside e2 (which starts at x=3 mm) -> MUST be invalid (validMask=0, des=0), NOT 1.0!
  assert.equal(out.validMask[0], 0);
  assert.equal(out.desVolume.data[0], 0);
  // Voxel i=4 (x=4 mm) is inside both -> valid, dES = (200-100)/(200+100) = 1/3
  const inIdx = 1 * 36 + 2 * 6 + 4;
  assert.equal(out.validMask[inIdx], 1);
  assert.ok(Math.abs(out.desVolume.data[inIdx] - 1 / 3) < 1e-4);
});

test("masks of one muscle stay separate ROIs, named by side or by file", async () => {
  const { extractMuscleRois } = await import("../src/muscles.js");
  const affine = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const volume = { dims: [6, 6, 6], affine, data: Float32Array.from({ length: 216 }, (_, i) => (i < 40 ? 1 : 0)) };
  const rois = (...names) => extractMuscleRois({
    muscleMasks: classifyStudy(names.map((name) => ({ name, volume, roleHint: "segmentation" }))).segmentation.muscleMasks,
  }).map(({ code, name, side }) => [code, name, side]);

  const bothSides = [["GM_L", "Medial Gastrocnemius (L)", "left"], ["GM_R", "Medial Gastrocnemius (R)", "right"]];
  assert.deepEqual(rois("left_GM.nii.gz", "right_GM.nii.gz"), bothSides);
  assert.deepEqual(rois("sub-01_GM_L.nii.gz", "sub-01_GM_R.nii.gz"), bothSides);
  assert.deepEqual(rois("sub-01_hemi-L_GM.nii.gz", "sub-01_hemi-R_GM.nii.gz"), bothSides);
  assert.deepEqual(rois("GM-L.nii.gz", "R-GM.nii.gz"), bothSides);
  assert.deepEqual(rois("GM_L_registered.nii.gz", "GM_R_registered.nii.gz"), bothSides);
  assert.deepEqual(rois("GM_L_axial.nii.gz", "GM_R_resampled_axial.nii.gz"), bothSides);
  assert.deepEqual(rois("sub-01_run-1_dir-AP_hemi-L_label-GM_mask.nii.gz", "lowerLeg_GM_R_final.nii.gz"), bothSides);
  assert.deepEqual(rois("sub-01-GM-L-mask.nii.gz", "right-leg_GM.nii.gz").map(([code]) => code), ["GM", "GM_R"]);

  const unsure = [
    "left_right_GM", "sub-R_GM", "dir-L_GM", "GM_R1", "GM_R-1", "GM_R_1", "GM_R_-1", "GM_L.2", "GRAPPA_R_2_GM",
    "right-handed_GM", "Left_handed_GM", "Right leg/GM", "upright_GM", "sub-Right_GM",
    "left-GM-R", "right-GM-L", "GM_L-right", "leftcalf_GM_R", "sub-R_left_GM",
    "Lt_GM_right", "Rt_GM_left", "RH_left_GM",
    "GM_sideRight_L", "GM_hemiLeft_R", "GM_legR_L", "Lft_GM_R", "GM_R_handed", "GM_L_handed", "handedness-R_GM_L",
    "RCalf_GM_L", "LCalf_GM_R", "RLeg_GM_L", "lleg_GM_R", "CALFRT_GM_L", "right_LTA_GM",
  ];
  for (const stem of unsure) {
    assert.deepEqual(rois(`${stem}.nii.gz`), [["GM", "Medial Gastrocnemius", null]], stem);
  }

  assert.deepEqual(rois("Left/GM.nii.gz", "Right/GM.nii.gz"), [
    ["GM", "Medial Gastrocnemius (Left/GM.nii.gz)", null],
    ["GM_2", "Medial Gastrocnemius (Right/GM.nii.gz)", null],
  ]);
  assert.deepEqual(rois("a/custom.nii.gz", "b/Custom.nii.gz").map(([code]) => code), ["custom", "Custom_2"]);

  const labels = { name: "labels.nii.gz", volume: { ...volume, data: volume.data.map((v, i) => v * (1 + (i % 3))) } };
  const left = { name: "left_GM.nii.gz", volume };
  assert.equal(classifyStudy([labels]).segmentation.labelMap.base, "labels.nii.gz");
  const both = classifyStudy([left, labels]);
  assert.equal(both.segmentation.labelMap, null, "results come from the masks, so the map must not be shown or edited");
  assert.equal(both.segmentation.muscleMasks.length, 1);
  assert.match(both.warnings.join(), /labels\.nii\.gz is not used/);
});

test("arm muscle masks, bilateral MuscleMap L/R ROIs, generic integer labels, and full-ROI DTI coverage work accurately", async () => {
  const { extractMuscleRois } = await import("../src/muscles.js");
  const { computeMuscleMetrics } = await import("../src/metrics.js");

  const aff = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const mkMask = () => ({ dims: [6, 6, 6], affine: aff, data: new Float32Array(216).fill(0).map((_, i) => (i < 40 ? 1 : 0)) });

  // 1. Arm masks (ECR, FCU, BR) stay distinct named ROIs and never become body masks
  const armStudy = classifyStudy([
    { name: "ECR.nii.gz", volume: mkMask(), roleHint: "segmentation" },
    { name: "FCU.nii.gz", volume: mkMask(), roleHint: "segmentation" },
    { name: "BR.nii.gz", volume: mkMask() }, // even without roleHint!
  ]);
  assert.equal(armStudy.segmentation.muscleMasks.length, 3);
  assert.equal(armStudy.counts.bodyMasks, 0);
  const armRois = extractMuscleRois({ muscleMasks: armStudy.segmentation.muscleMasks });
  assert.deepEqual(armRois.map((r) => r.code).sort(), ["BR", "ECR", "FCU"]);

  // 2. Bilateral WholeBody v1.4 labels separate Left (8141) and Right (8142)
  const biData = new Float32Array(216);
  biData.fill(8141, 0, 30);
  biData.fill(8142, 30, 60);
  const biRois = extractMuscleRois({ labelMapVolume: { dims: [6, 6, 6], affine: aff, data: biData } });
  assert.deepEqual(biRois.map((r) => r.code), ["GM_L", "GM_R"]);

  // 3. Generic integer labels (1, 3) stay ROI1/ROI3 unless workshop-leg is explicitly chosen
  const genData = new Float32Array(216);
  genData.fill(1, 0, 30);
  genData.fill(3, 30, 60);
  const genRois = extractMuscleRois({ labelMapVolume: { dims: [6, 6, 6], affine: aff, data: genData } });
  assert.deepEqual(genRois.map((r) => r.code), ["ROI1", "ROI3"]);

  // 4. Anatomical DTI coverage denominator reflects partial FOV overlap (50%, not 100%)
  const anatData = new Float32Array(10 * 1 * 1).fill(1); // x = 0..9 (10 voxels)
  const anatVol = { dims: [10, 1, 1], affine: aff, data: anatData };
  const dtiVol = { dims: [5, 1, 1], affine: aff, data: new Float32Array(5).fill(0.4) }; // only x = 0..4!
  const dtiMask = { dims: [5, 1, 1], affine: aff, data: new Float32Array(5).fill(1) };
  const tensorStub = {
    fa: dtiVol,
    md: dtiVol,
    ad: dtiVol,
    rd: dtiVol,
    validMask: new Uint8Array(5).fill(1),
  };
  const m = computeMuscleMetrics({
    roi: { code: "ROI1", name: "Region 1", source: "test" },
    anatomicalMaskVol: anatVol,
    dtiRoiMaskVol: dtiMask,
    tensorResult: tensorStub,
  });
  assert.ok(Math.abs(m.dtiCoveragePct - 50) < 1e-6, `expected 50% coverage, got ${m.dtiCoveragePct}`);
});

test("one looping fibre does not change the tortuosity reported for a muscle", async () => {
  const { computeMuscleMetrics } = await import("../src/metrics.js");
  // A fibre that rises `height` halfway along a 6 mm chord: height 4 gives 10 / 6.
  const bent = (height) => new Float32Array([0, 0, 0, 3, height, 0, 6, 0, 0]);
  const loop = new Float32Array([0, 0, 0, 100, 0, 0, 100, 100, 0, 0, 1, 0]);
  const closedLoop = new Float32Array([0, 0, 0, 100, 0, 0, 100, 100, 0, 0, 0, 0]);
  const reported = (streamlines) => {
    const metrics = computeMuscleMetrics({ roi: { code: "SOL", name: "Soleus", source: "test" }, tractResult: { streamlines, attempted: streamlines.length } });
    const [header, row] = formatMetricsTable([metrics]).trim().split("\n").map((line) => line.split(","));
    return Number(row[header.indexOf("Tortuosity_median")]);
  };

  assert.equal(reported([bent(0), bent(4), bent(4), bent(4)]), 1.6667);
  assert.equal(reported([bent(0), bent(4), bent(4), loop]), 1.6667);
  assert.equal(reported([bent(0), bent(0), bent(4), bent(4), closedLoop]), 1.6667, "a closed loop is not a straight fibre");
});

test("writeTck handles 1000 streamlines across offset digit boundaries without hanging and writeVtkPolyData emits SPACE=RAS", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => new Float32Array([i, 1, 2, i + 1, 3, 4]));
  const tck = writeTck(lines, { roi: "SOL", fa_cutoff: 0.1 });
  const textHead = new TextDecoder().decode(tck.subarray(0, 200));
  const match = textHead.match(/file: \. (\d+)\nEND\n/);
  assert.ok(match, "TCK header must contain decimal file offset");
  assert.ok(!match[1].startsWith("0"), "TCK offset must not have leading zeros");
  const offset = Number(match[1]);
  assert.equal(offset % 4, 0);
  const view = new DataView(tck.buffer, tck.byteOffset + offset);
  // First coordinate of first streamline
  assert.equal(view.getFloat32(0, true), 0);
  assert.equal(view.getFloat32(4, true), 1);
  // NaN separator after 2 points (6 floats = 24 bytes)
  assert.ok(Number.isNaN(view.getFloat32(24, true)));
  // Terminal Inf triplet at end
  const lastFloatOff = tck.byteLength - offset - 12;
  assert.equal(view.getFloat32(lastFloatOff, true), Infinity);

  const vtk = new TextDecoder().decode(writeVtkPolyData(lines.slice(0, 2), "Test Tracts"));
  assert.ok(vtk.split("\n")[1].includes("SPACE=RAS"), "VTK header line 2 must declare SPACE=RAS");
});

test("semi-automatic limb compartment body mask auto-generates from FSE without Mask1..3 and honors manual editedBodyMask override", async () => {
  const { files } = buildSyntheticLimbPhantom();
  // Strip uploaded Mask1..3 files so pipeline must auto-generate body mask from FSE
  const noMasks = files.filter((f) => !/^Mask\d/i.test(f.name));
  const items = loadPhantomAsItems(noMasks);
  const study = classifyStudy(items);
  assert.equal(study.counts.bodyMasks, 0);

  const outAuto = await runLimbStackPipeline(study, {
    labelScheme: "workshop-leg",
    bodyMaskMode: "auto",
    bodyMaskThreshold: 0.25,
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  assert.equal(outAuto.bodyMaskSource, "auto-fse-otsu");
  assert.ok(outAuto.bodyMask, "auto-generated bodyMask must be emitted");
  const maskOnCount = outAuto.bodyMask.data.reduce((s, v) => s + (v > 0.5 ? 1 : 0), 0);
  const totalVoxels = outAuto.bodyMask.data.length;
  assert.ok(maskOnCount > totalVoxels * 0.1 && maskOnCount < totalVoxels * 0.9, `unexpected body mask fraction ${maskOnCount}/${totalVoxels}`);
  // Corner voxel (background air) must be zero in body mask, UTE dES, and synthetic DTI FA
  assert.equal(outAuto.bodyMask.data[0], 0);
  assert.equal(outAuto.uteDes.data[0], 0);
  assert.equal(outAuto.tensor.fa.data[0], 0);

  // bodyMaskMode: "generate" overrides uploaded Mask1..3
  const fullStudy = classifyStudy(loadPhantomAsItems(files));
  assert.equal(fullStudy.counts.bodyMasks, 3);
  const outGen = await runLimbStackPipeline(fullStudy, {
    labelScheme: "workshop-leg",
    bodyMaskMode: "generate",
    bodyMaskThreshold: 0.25,
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  assert.equal(outGen.bodyMaskSource, "auto-fse-otsu");

  // Manual editedBodyMask override zeroes out the inferior half of the limb in both UTE dES and DTI FA
  const editedData = new Uint8Array(outAuto.bodyMask.data.length);
  const [nx, ny, nz] = outAuto.bodyMask.dims;
  const halfZ = Math.floor(nz / 2);
  for (let k = halfZ; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const idx = k * nx * ny + j * nx + i;
        editedData[idx] = outAuto.bodyMask.data[idx] > 0.5 ? 1 : 0;
      }
    }
  }
  const outEdited = await runLimbStackPipeline(fullStudy, {
    labelScheme: "workshop-leg",
    editedBodyMask: { dims: outAuto.bodyMask.dims.slice(0, 3), affine: outAuto.bodyMask.affine, data: editedData },
    registrationMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  });
  assert.equal(outEdited.bodyMaskSource, "manual-edited");
  // Inferior slice (k = 0) of FA should be completely zeroed out by editedBodyMask
  const [dnx, dny] = outEdited.tensor.fa.dims;
  const infFaSum = outEdited.tensor.fa.data.slice(0, dnx * dny).reduce((s, v) => s + v, 0);
  assert.equal(infFaSum, 0, "manual editedBodyMask must mask out inferior DTI slices");
});

test("labels edited by hand replace uploaded labels and a new segmentation, and keep their label names", async () => {
  const { files } = buildSyntheticLimbPhantom();
  const study = classifyStudy(loadPhantomAsItems(files));
  const uploaded = study.segmentation.labelMap.volume;
  const wholebodyGm = 8141;
  const volume = { ...uploaded, data: Float32Array.from(uploaded.data, (value) => (value === 1 ? wholebodyGm : 0)) };
  const options = { registrationMode: "none", degibbs: false, sdcAndEddy: false, runTractography: false };
  const editedLabels = { volume, labelSpaceId: "musclemap-wholebody-v1.4", engine: "musclemap-wholebody-v1.4" };
  const engines = { segmentMuscles: () => assert.fail("the muscles must not be segmented again") };

  const plain = await runLimbStackPipeline(study, { ...options, labelScheme: "workshop-leg" });
  assert.ok(plain.rois.length > 1);
  assert.equal(plain.provenance.labelsEdited, undefined);

  for (const segmentation of [study.segmentation, { labelMap: null, muscleMasks: [] }]) {
    const out = await runLimbStackPipeline(
      { ...study, segmentation },
      { ...options, editedLabels, runSegmentation: true },
      engines,
    );
    assert.equal(out.segmentation, volume);
    assert.equal(out.labelSpaceId, "musclemap-wholebody-v1.4");
    assert.deepEqual(out.rois.map(({ code, name, side, labelValues }) => [code, name, side, labelValues]), [
      ["GM_L", "Medial Gastrocnemius (L)", "left", [wholebodyGm]],
    ]);
    assert.equal(out.metrics.length, 1);
    assert.equal(out.provenance.engines.segmentation, "musclemap-wholebody-v1.4");
    assert.equal(out.provenance.labelsEdited, true);
  }
});

test("MuscleMap whole-body pelvis/thigh dictionary names ROIs, excludes bones, infers thigh anatomy, and builds full 28-ROI MaskEditor LUT", async () => {
  const {
    MUSCLEMAP_THIGH_MUSCLES,
    buildEditableLabelColormap,
    buildRoiDisplayColormap,
    extractMuscleRois,
    inferAnatomicalRegion,
  } = await import("../src/muscles.js");

  const aff = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  // Build a synthetic thigh+pelvis MuscleMap wholebody volume containing 13 thigh pairs (26)
  // + Gluteus Maximus L/R (6121, 6122 -> 28 muscles) + Femur L/R bones (6171, 6172).
  const ids = [
    6121, 6122,
    ...MUSCLEMAP_THIGH_MUSCLES.flatMap((m) => m.wholebodyValues),
    6171, 6172,
  ];
  const voxelsPerLabel = 30;
  const data = new Float32Array(ids.length * voxelsPerLabel);
  ids.forEach((id, idx) => data.fill(id, idx * voxelsPerLabel, (idx + 1) * voxelsPerLabel));
  const vol = { dims: [voxelsPerLabel, ids.length, 1], affine: aff, data };

  // 1. Auto-detects wholebody v1.4 even when max label is 7222 (< 8000), names real muscles, excludes femur bones
  const rois = extractMuscleRois({ labelMapVolume: vol, minVoxels: 20 });
  assert.equal(rois.length, 28);
  assert.ok(rois.every((r) => r.source === "musclemap-wholebody-v1.4"));
  assert.ok(rois.some((r) => r.code === "GMAX_L" && r.name === "Gluteus Maximus (L)"));
  assert.ok(rois.some((r) => r.code === "VL_L" && r.name === "Vastus Lateralis (L)"));
  assert.ok(rois.some((r) => r.code === "AB_R" && r.name === "Adductor Brevis (R)"));
  assert.ok(!rois.some((r) => r.labelValues.includes(6171) || r.labelValues.includes(6172)), "femur bones must be excluded from trackable muscle ROIs");

  // 2. Anatomical region inference matches thigh/pelvis labels over default lower-leg
  assert.equal(inferAnatomicalRegion({ labelMapVolume: vol, fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["thigh-anatomy-00.nii.gz"], fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["forearm_fse.nii.gz"], fallbackBodyPart: "leg" }), "arm");
  const legVol = { dims: [6, 6, 2], affine: aff, data: new Float32Array(72).fill(8141) };
  assert.equal(inferAnatomicalRegion({ labelMapVolume: legVol, fallbackBodyPart: "thigh" }), "leg");

  // 3. Display LUT and MaskEditor LUT cover all 28 ROIs (+ bone label 29) with opaque vivid colors (never transparent for index >= 7)
  const displayLut = buildRoiDisplayColormap(rois);
  assert.equal(displayLut.R.length, 29);
  assert.equal(displayLut.A[0], 0);
  for (let i = 1; i <= 28; i++) {
    assert.equal(displayLut.I[i], i);
    assert.equal(displayLut.A[i], 255);
    assert.ok(displayLut.R[i] + displayLut.G[i] + displayLut.B[i] > 0, `display LUT index ${i} must be visible`);
  }

  const editToOrig = new Map(ids.map((orig, idx) => [idx + 1, orig]));
  const editLut = buildEditableLabelColormap(editToOrig, rois);
  assert.equal(editLut.R.length, 31);
  assert.equal(editLut.A[0], 0);
  assert.equal(editLut.labels[1], "GMAX_L (Gluteus Maximus (L))");
  assert.equal(editLut.labels[29], "Femur (L)");
  for (let i = 1; i <= 30; i++) {
    assert.equal(editLut.I[i], i);
    assert.equal(editLut.A[i], 255);
    assert.ok(editLut.R[i] + editLut.G[i] + editLut.B[i] > 0, `MaskEditor LUT index ${i} must be visible`);
  }
});

test("mixed custom label maps never silently drop ROIs under generic or auto label schemes", async () => {
  const { extractMuscleRois, inferAnatomicalRegion } = await import("../src/muscles.js");
  const aff = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  const makeVol = (ids, voxelsPerLabel = 30) => {
    const data = new Float32Array(ids.length * voxelsPerLabel);
    ids.forEach((id, idx) => data.fill(id, idx * voxelsPerLabel, (idx + 1) * voxelsPerLabel));
    return { dims: [voxelsPerLabel, ids.length, 1], affine: aff, data };
  };

  // Mixed generic maps with an accidental MuscleMap ID collision must stay generic and keep EVERY label
  const mixedCases = [
    [1, 2, 7101],
    [1, 2, 6171],
    [1, 2, 3, 2101],
  ];
  for (const ids of mixedCases) {
    const vol = makeVol(ids);
    const expectedCodes = ids.map((id) => `ROI${id}`);
    for (const labelScheme of ["generic", "auto"]) {
      const rois = extractMuscleRois({ labelMapVolume: vol, labelScheme, minVoxels: 20 });
      assert.deepEqual(
        rois.map((r) => r.code),
        expectedCodes,
        `ids=${JSON.stringify(ids)} scheme=${labelScheme} must preserve all generic ROIs`,
      );
      assert.ok(rois.every((r) => r.source === "uploaded-labelmap"));
    }
  }

  // Explicit labelScheme: "generic" must NEVER classify even pure MuscleMap IDs as MuscleMap
  const pureWholebody = makeVol([8141, 8142, 6171]);
  const forcedGeneric = extractMuscleRois({ labelMapVolume: pureWholebody, labelScheme: "generic", minVoxels: 20 });
  assert.deepEqual(forcedGeneric.map((r) => r.code), ["ROI6171", "ROI8141", "ROI8142"]);

  // Matched MuscleMap volume with an extra custom non-bone ROI preserves the custom ROI while excluding known bone
  const mostlyMuscleMap = makeVol([7101, 7102, 7111, 7112, 6171, 9999]);
  const matchedRois = extractMuscleRois({ labelMapVolume: mostlyMuscleMap, labelScheme: "auto", minVoxels: 20 });
  assert.deepEqual(matchedRois.map((r) => r.code), ["VL_L", "VL_R", "VI_L", "VI_R", "ROI9999"]);

  // Mixed custom labels containing 7101 must NOT override filename region inference
  assert.equal(
    inferAnatomicalRegion({
      labelMapVolume: makeVol([1, 2, 7101]),
      filenames: ["left_arm_fse.nii.gz"],
      fallbackBodyPart: "leg",
    }),
    "arm",
  );
});

test("underscore-delimited filenames infer thigh and arm anatomy accurately and resolve acquisition matrix", async () => {
  const { inferAnatomicalRegion } = await import("../src/muscles.js");
  const aff = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1]);
  const fseVol = { dims: [8, 8, 4], affine: aff, data: new Float32Array(256).fill(200) };

  assert.equal(inferAnatomicalRegion({ filenames: ["subject_thigh_fse.nii.gz"], fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["sub-01_thigh_T2w.nii.gz"], fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["left_arm_fse.nii.gz"], fallbackBodyPart: "leg" }), "arm");
  // Compound anatomical substrings (CamelCase and suffixed anatomical terms) match their region
  assert.equal(inferAnatomicalRegion({ filenames: ["LeftForearm_T2.nii.gz"], fallbackBodyPart: "leg" }), "arm");
  assert.equal(inferAnatomicalRegion({ filenames: ["MidCalf_FSE.nii.gz"], fallbackBodyPart: "thigh" }), "leg");
  assert.equal(inferAnatomicalRegion({ filenames: ["tibialis_anterior.nii.gz"], fallbackBodyPart: "thigh" }), "leg");
  assert.equal(inferAnatomicalRegion({ filenames: ["biceps_femoris.nii.gz"], fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["left_biceps.femoris_fse.nii.gz"], fallbackBodyPart: "leg" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["calf_triceps_surae_fse.nii.gz"], fallbackBodyPart: "thigh" }), "leg");
  assert.equal(inferAnatomicalRegion({ filenames: ["triceps_surae.nii.gz"], fallbackBodyPart: "thigh" }), "leg");
  assert.equal(inferAnatomicalRegion({ filenames: ["left_triceps_fse.nii.gz"], fallbackBodyPart: "leg" }), "arm");
  // Non-anatomical substrings must not trigger false matches on guarded short words
  assert.equal(inferAnatomicalRegion({ filenames: ["warm_phantom.nii.gz"], fallbackBodyPart: "thigh" }), "thigh");
  assert.equal(inferAnatomicalRegion({ filenames: ["legacy_scan.nii.gz"], fallbackBodyPart: "arm" }), "arm");
  assert.equal(inferAnatomicalRegion({ filenames: ["chip_phantom.nii.gz"], fallbackBodyPart: "arm" }), "arm");

  const thighStudy = classifyStudy([{ name: "subject_thigh_fse.nii.gz", volume: fseVol }]);
  assert.equal(thighStudy.bodyPart, "thigh");
  assert.equal(thighStudy.acqMatrix, 256);
  assert.equal(thighStudy.acqMatrixFromSidecar, false);

  const bidsThighStudy = classifyStudy([{ name: "sub-01_thigh_T2w.nii.gz", volume: fseVol }]);
  assert.equal(bidsThighStudy.bodyPart, "thigh");
  assert.equal(bidsThighStudy.acqMatrix, 256);

  const armStudy = classifyStudy([{ name: "left_arm_fse.nii.gz", volume: fseVol }]);
  assert.equal(armStudy.bodyPart, "arm");
  assert.equal(armStudy.acqMatrix, 192);
  assert.equal(armStudy.acqMatrixFromSidecar, false);

  // Overriding bodyPart to "arm" on a non-sidecar leg study resolves arm's 192 acquisition matrix
  const neutralStudy = classifyStudy([{ name: "scan_fse.nii.gz", volume: fseVol }]);
  assert.equal(neutralStudy.bodyPart, "leg");
  assert.equal(neutralStudy.acqMatrix, 256);
  const armRun = await runLimbStackPipeline(neutralStudy, {
    bodyPart: "arm",
    registrationMode: "none",
    bodyMaskMode: "none",
    runTractography: false,
  });
  assert.equal(armRun.provenance.bodyPart, "arm");
  assert.equal(armRun.provenance.acqMatrix, 192);
});

test("runMuscleTractographyAndMetrics skips fibre tracking when disabled and matches pipeline tracking when enabled", async () => {
  const { files } = buildSyntheticLimbPhantom();
  const study = classifyStudy(loadPhantomAsItems(files));
  const options = { labelScheme: "workshop-leg", registrationMode: "none", degibbs: false, sdcAndEddy: false };
  const base = await runLimbStackPipeline(study, { ...options, runTractography: false });
  const full = await runLimbStackPipeline(study, { ...options, runTractography: true, trackScale: 0.05 });

  const noTrackProgress = [];
  const noTrack = runMuscleTractographyAndMetrics(base, {
    runTractography: false,
    progressStart: 0.1,
    progressSpan: 0.85,
    onProgress: (value, message) => noTrackProgress.push({ value, message }),
  });
  assert.deepEqual(noTrack.tracts, []);
  assert.deepEqual(noTrack.metrics, base.metrics);
  assert.equal(noTrack.metrics.length, 2);
  assert.ok(noTrack.metrics.every((row) => row.tractCount === 0 && row.meanFA > 0.2 && row.volumeMl > 0));
  assert.ok(noTrackProgress.length === 2);
  assert.ok(noTrackProgress.every(({ value, message }) => value >= 0.1 && value < 0.95 && !/tracking/i.test(message)));

  const trackProgress = [];
  const tracked = runMuscleTractographyAndMetrics(base, {
    runTractography: true,
    trackScale: 0.05,
    faCutoff: 0.1,
    maxAngleDeg: 60,
    seed: 1337,
    progressStart: 0.1,
    progressSpan: 0.85,
    onProgress: (value, message) => trackProgress.push({ value, message }),
  });
  assert.ok(tracked.metrics.find((m) => m.code === "GM").tractCount >= 10);
  assert.ok(tracked.metrics.find((m) => m.code === "SOL").tractCount >= 20);
  assert.deepEqual(tracked.metrics, full.metrics);
  assert.deepEqual(tracked.tracts, full.tracts);
  assert.ok(trackProgress.every(({ message }) => message.startsWith("Tracking ")));
  assert.ok(Math.abs(trackProgress[0].value - 0.1) < 1e-6);
  assert.ok(Math.abs(trackProgress[1].value - 0.525) < 1e-6);

  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () => runMuscleTractographyAndMetrics(base, { runTractography: false, signal: controller.signal }),
    { name: "AbortError" },
  );
});

test("erasing one muscle leaves the fibres of the others unchanged", async () => {
  const { files } = buildSyntheticLimbPhantom();
  const study = classifyStudy(loadPhantomAsItems(files));
  const options = { labelScheme: "workshop-leg", registrationMode: "none", degibbs: false, sdcAndEddy: false, trackScale: 0.05 };
  const before = await runLimbStackPipeline(study, options);
  assert.deepEqual(before.rois.map((roi) => roi.code), ["GM", "SOL"]);

  const [erased] = before.rois[0].labelValues;
  const volume = { ...before.segmentation, data: before.segmentation.data.map((value) => (value === erased ? 0 : value)) };
  const after = await runLimbStackPipeline(study, {
    ...options,
    editedLabels: { volume, labelSpaceId: before.labelSpaceId, engine: "uploaded" },
  });
  assert.deepEqual(after.rois.map((roi) => roi.code), ["SOL"]);
  assert.ok(after.tracts[0].accepted >= 20);
  assert.ok(isDeepStrictEqual(after.tracts[0].streamlines, before.tracts[1].streamlines), "SOL fibres changed");
});

test("uploaded label map keeps its detected label space across edits when erasing changes the known-label ratio", async () => {
  const aff = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1]);
  const makeLabelVol = (ids, voxelsPerLabel = 30) => {
    const data = new Float32Array(Math.max(1, ids.length) * voxelsPerLabel);
    ids.forEach((id, idx) => data.fill(id, idx * voxelsPerLabel, (idx + 1) * voxelsPerLabel));
    return { dims: [voxelsPerLabel, Math.max(1, ids.length), 1], affine: aff, data };
  };
  const fseVol = { dims: [30, 5, 1], affine: aff, data: new Float32Array(150).fill(200) };
  const opts = {
    labelScheme: "auto",
    registrationMode: "none",
    bodyMaskMode: "none",
    degibbs: false,
    sdcAndEddy: false,
    runTractography: false,
  };

  // 4 known whole-body muscles + 1 custom label (80% -> recognized as musclemap-wholebody-v1.4)
  const study = classifyStudy([
    { name: "Ax_T1_FSE_Leg1.nii.gz", volume: fseVol },
    { name: "muscle_labels.nii.gz", volume: makeLabelVol([7101, 7102, 7111, 7112, 9999]), roleHint: "segmentation" },
  ]);
  const initial = await runLimbStackPipeline(study, opts);
  assert.deepEqual(initial.rois.map((r) => r.code), ["VL_L", "VL_R", "VI_L", "VI_R", "ROI9999"]);
  assert.equal(initial.labelSpaceId, "musclemap-wholebody-v1.4");

  // Erasing one known muscle leaves 3/4 (75% < 80%), which must keep muscle names via initial.labelSpaceId
  const erasedOne = {
    ...initial.segmentation,
    data: Float32Array.from(initial.segmentation.data, (v) => (v === 7112 ? 0 : v)),
  };
  const afterErase = await runLimbStackPipeline(study, {
    ...opts,
    editedLabels: {
      volume: erasedOne,
      labelSpaceId: initial.labelSpaceId,
      engine: initial.provenance.engines.segmentation,
    },
  });
  assert.deepEqual(afterErase.rois.map((r) => r.code), ["VL_L", "VL_R", "VI_L", "ROI9999"]);

  // Reverse case: custom map [1, 2, 7101] must stay custom even after erasing 1 and 2 leaves only 7101
  const customStudy = classifyStudy([
    { name: "Ax_T1_FSE_Leg1.nii.gz", volume: fseVol },
    { name: "muscle_labels.nii.gz", volume: makeLabelVol([1, 2, 7101]), roleHint: "segmentation" },
  ]);
  const customInitial = await runLimbStackPipeline(customStudy, opts);
  assert.deepEqual(customInitial.rois.map((r) => r.code), ["ROI1", "ROI2", "ROI7101"]);
  assert.equal(customInitial.labelSpaceId, "custom");

  const only7101 = {
    ...customInitial.segmentation,
    data: Float32Array.from(customInitial.segmentation.data, (v) => (v === 7101 ? v : 0)),
  };
  const customAfterErase = await runLimbStackPipeline(customStudy, {
    ...opts,
    editedLabels: {
      volume: only7101,
      labelSpaceId: customInitial.labelSpaceId,
      engine: customInitial.provenance.engines.segmentation,
    },
  });
  assert.deepEqual(customAfterErase.rois.map((r) => r.code), ["ROI7101"]);
});

test("custom labels keep their own colours in the editor when others are erased", async () => {
  const { buildEditableLabelColormap, extractMuscleRois } = await import("../src/muscles.js");
  const editToOrig = new Map([[1, 1], [2, 2], [3, 3]]);
  const lutFor = (present, kept) => {
    const data = Float32Array.from({ length: 90 }, (_, i) => (present.includes(1 + Math.floor(i / 30)) ? 1 + Math.floor(i / 30) : 0));
    const rois = extractMuscleRois({ labelMapVolume: { dims: [30, 3, 1], affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], data } });
    return buildEditableLabelColormap(editToOrig, rois, {}, kept);
  };
  const colors = (lut) => [1, 2, 3].map((id) => [lut.R[id], lut.G[id], lut.B[id]]);

  const original = colors(lutFor([1, 2, 3]));
  const kept = new Map(original.map((color, i) => [i + 1, { color }]));
  assert.equal(new Set(original.map(String)).size, 3);
  assert.deepEqual(colors(lutFor([2, 3], kept)), original);
  assert.deepEqual(colors(lutFor([3], kept)), original);
});

test("runLimbStackPipeline warns on a gap between stitched slabs and notes it in metrics", async () => {
  const mkSlab = (z0, val) => ({
    dims: [8, 8, 4],
    affine: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, z0, 0, 0, 0, 1]),
    data: new Float32Array(8 * 8 * 4).fill(val),
  });
  const maskData = new Float32Array(8 * 8 * 14).fill(0);
  for (let i = 0; i < 64; i++) maskData[i] = 1;
  const gmMask = {
    dims: [8, 8, 14],
    affine: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1]),
    data: maskData,
  };
  const study = classifyStudy([
    { name: "slab_upper_fse.nii.gz", volume: mkSlab(50, 200) },
    { name: "slab_lower_fse.nii.gz", volume: mkSlab(0, 180) },
    { name: "GM.nii.gz", volume: gmMask, roleHint: "muscle-mask" },
  ]);
  const logs = [];
  const out = await runLimbStackPipeline(study, {
    registrationMode: "none",
    bodyMaskMode: "none",
    runTractography: false,
    onLog: (msg) => logs.push(msg),
  });
  assert.equal(out.fseSeams.length, 1);
  assert.equal(out.fseSeams[0].gapSlices, 6);
  assert.equal(out.fseSeams[0].gapMm, 30);
  assert.ok(out.warnings.some((w) => /6 missing slice\(s\) \(30\.0 mm\)/.test(w)));
  assert.ok(logs.some((l) => /6 missing slice\(s\) \(30\.0 mm\)/.test(l)));
  assert.match(out.metrics[0].note, /6 missing slices, 30\.0 mm/);
  assert.match(formatMetricsTable(out.metrics), /6 missing slices, 30\.0 mm/);

  // Recomputing stage 5 (e.g. after editing labels) keeps the station-gap note once and not twice, even with tracking off.
  const recomputed = runMuscleTractographyAndMetrics(out, { runTractography: false });
  assert.equal(recomputed.tracts.length, 0);
  assert.equal(recomputed.metrics.length, out.metrics.length);
  assert.match(recomputed.metrics[0].note, /6 missing slices, 30\.0 mm/);
  assert.equal((recomputed.metrics[0].note.match(/Station gap/g) ?? []).length, 1);

  // Same 6-slice (30 mm) gap present in both FSE and DTI must be reported per contrast, never summed to 12/60 mm.
  const dwiSlab = (z0) => {
    const data = new Float32Array(8 * 8 * 4 * 7).fill(200);
    data.fill(300, 0, 256);
    return {
      dims: [8, 8, 4, 7],
      affine: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5, z0, 0, 0, 0, 1]),
      data,
    };
  };
  const bval = [0, 500, 500, 500, 500, 500, 500];
  const bvec = [
    [0, 1, 0, 0, 0.707, 0.707, 0],
    [0, 0, 1, 0, 0.707, 0, 0.707],
    [0, 0, 0, 1, 0, 0.707, 0.707],
  ];
  const multiStudy = classifyStudy([
    { name: "slab_upper_fse.nii.gz", volume: mkSlab(50, 200) },
    { name: "slab_lower_fse.nii.gz", volume: mkSlab(0, 180) },
    { name: "slab_upper_dti_ap.nii.gz", volume: dwiSlab(50), bval, bvec },
    { name: "slab_lower_dti_ap.nii.gz", volume: dwiSlab(0), bval, bvec },
    { name: "GM.nii.gz", volume: gmMask, roleHint: "muscle-mask" },
  ]);
  const multiOut = await runLimbStackPipeline(multiStudy, {
    registrationMode: "none",
    bodyMaskMode: "none",
    runTractography: false,
  });
  assert.match(multiOut.metrics[0].note, /FSE: 6 missing slices \(30\.0 mm\)/);
  assert.match(multiOut.metrics[0].note, /DTI: 6 missing slices \(30\.0 mm\)/);
  assert.doesNotMatch(multiOut.metrics[0].note, /12 missing|60\.0 mm/);
  const recomputedMulti = runMuscleTractographyAndMetrics(multiOut, { runTractography: false });
  assert.equal(recomputedMulti.tracts.length, 0);
  assert.match(recomputedMulti.metrics[0].note, /FSE: 6 missing slices \(30\.0 mm\)/);
  assert.match(recomputedMulti.metrics[0].note, /DTI: 6 missing slices \(30\.0 mm\)/);
  assert.equal((recomputedMulti.metrics[0].note.match(/Station gap/g) ?? []).length, 1);
});

test("runLimbStackPipeline refuses a 4D series without .bval/.bvec instead of returning zero outputs", async () => {
  const boldVol = {
    dims: [4, 4, 4, 12],
    affine: new Float64Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]),
    data: new Float32Array(4 * 4 * 4 * 12).fill(50),
  };
  const study = classifyStudy([{ name: "bold_12vol.nii.gz", volume: boldVol }]);
  await assert.rejects(
    runLimbStackPipeline(study, { registrationMode: "none", bodyMaskMode: "none", runTractography: false }),
    /4D series needs matching \.bval and \.bvec files; nothing was processed/,
  );
});
