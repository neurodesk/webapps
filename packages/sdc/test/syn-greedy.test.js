// The greedy backend's pieces (src/syn/greedy.js) that need no registration: the prior's ITK
// matrix in greedy's form, the centre-of-mass start, and the Laplacian.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { writeMatTransform } from '@neurodesk/hmc-registration/mat';
import { alignHeaderToSform, centreOfMass, gaussianLaplacian, matToGreedyMatrix } from '../src/syn/greedy.js';

const rows = (text) => text.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
const apply = (m, p) => [0, 1, 2].map((r) => m[r][0] * p[0] + m[r][1] * p[1] + m[r][2] * p[2] + m[r][3]);

test('an ITK affine with a centre maps the same points as its greedy matrix, in RAS', () => {
  const c = Math.cos(0.3);
  const s = Math.sin(0.3);
  const A = [1.1 * c, -s, 0.05, s, 0.9 * c, 0.02, -0.03, 0.01, 1.2];
  const t = [4, -7, 2.5];
  const centre = [10, -20, 30];
  const greedy = rows(matToGreedyMatrix(writeMatTransform({ transform: 'AffineTransform_double_3_3', parameters: [...A, ...t], fixed: centre })));
  assert.deepEqual(greedy[3], [0, 0, 0, 1]);
  for (const lps of [[0, 0, 0], [12, -5, 40], [-30, 22, -8]]) {
    // ITK, in LPS: y = A (x - c) + t + c.
    const y = [0, 1, 2].map((r) => [0, 1, 2].reduce((sum, k) => sum + A[3 * r + k] * (lps[k] - centre[k]), 0) + t[r] + centre[r]);
    const ras = [-lps[0], -lps[1], lps[2]];
    const mapped = apply(greedy, ras);
    [-y[0], -y[1], y[2]].forEach((v, i) => assert.ok(Math.abs(mapped[i] - v) < 1e-9, `${mapped} vs ${y}`));
  }
  assert.throws(() => matToGreedyMatrix(writeMatTransform({ transform: 'Euler3DTransform_double_3_3', parameters: [0, 0, 0, 0, 0, 0], fixed: [0, 0, 0] })), /not a 3D affine/);
});

test('the centre of mass is intensity-weighted and in RAS millimetres', () => {
  const dims = [4, 3, 2];
  const data = new Float64Array(24);
  data[1 + 4 * (2 + 3 * 1)] = 3; // voxel (1, 2, 1)
  data[3] = 1; // voxel (3, 0, 0)
  const affine = [[2, 0, 0, -5], [0, 1, 0, 10], [0, 0, 3, 0], [0, 0, 0, 1]];
  const com = centreOfMass({ data, dims, affine });
  const expected = [(3 * (2 - 5) + (6 - 5)) / 4, (3 * 12 + 10) / 4, (3 * 3 + 0) / 4];
  com.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-12, `${com}`));
  assert.throws(() => centreOfMass({ data: new Float64Array(24), dims, affine }), /no positive voxel/);
});

test('the Gaussian Laplacian is exact on quadratics, per mm², with anisotropic voxels', () => {
  // f = x² + 2 y² - z² (mm) has Laplacian 2 + 4 - 2 = 4 everywhere, whatever the smoothing.
  const dims = [24, 20, 18];
  const affine = [[2, 0, 0, -20], [0, 1.2, 0, -10], [0, 0, 1.5, -12], [0, 0, 0, 1]];
  const values = new Float64Array(dims[0] * dims[1] * dims[2]);
  for (let k = 0; k < dims[2]; k++) {
    for (let j = 0; j < dims[1]; j++) {
      for (let i = 0; i < dims[0]; i++) {
        const [x, y, z] = apply(affine, [i, j, k]);
        values[i + dims[0] * (j + dims[1] * k)] = x * x + 2 * y * y - z * z;
      }
    }
  }
  const laplacian = gaussianLaplacian(values, dims, affine, 1.5);
  // Away from the edges, where the repeated edge voxels end the quadratic.
  for (const [i, j, k] of [[12, 10, 9], [8, 7, 6], [15, 12, 11]]) {
    const v = laplacian[i + dims[0] * (j + dims[1] * k)];
    assert.ok(Math.abs(v - 4) < 1e-9, `${v} at ${[i, j, k]}`);
  }
});

// The two backends side by side: the chain order and the ITK conversion, then a whole run.
import { createRegistrationPool } from '@neurodesk/hmc/pool';
import { spawnRegistrationThread } from '@neurodesk/hmc/node';
import { greedyBackend } from '../src/syn/greedy.js';
import { readImage } from '../src/syn/nifti.js';
import { nodeRuntime, runGreedy } from '../src/syn/node.js';
import { antsBackend, correctSusceptibility, outputNames } from '../src/syn/pipeline.js';
import { synthetic } from './syn-fixture.js';

/** An ITK affine .mat: a rotation of `angle` about z, a scale and a translation, about `centre`. */
function itkAffine(angle, scale, translation, centre) {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return writeMatTransform({ transform: 'AffineTransform_double_3_3', parameters: [scale * c, -s, 0, s, scale * c, 0, 0, 0.02, scale, ...translation], fixed: centre });
}

test('greedy resamples through an inverted three-transform chain as antsApplyTransforms does', { timeout: 600_000 }, async (t) => {
  const subject = synthetic();
  const pool = createRegistrationPool({ spawn: spawnRegistrationThread, workers: 1 });
  t.after(() => pool.close());
  const ants = antsBackend(pool, 1234);
  const greedy = greedyBackend(runGreedy);
  // pipeline.js's prior chain: [epi2anat, inverted], [anat2std, inverted], atlas2std.
  const mats = [itkAffine(0.08, 1.02, [3, -2, 1], [5, -4, 6]), itkAffine(-0.05, 0.97, [-1, 4, -2], [0, 2, -3]), itkAffine(0.03, 1.01, [2, 1, -1], [-6, 0, 4])];
  const chain = (backend) => [
    { name: 'epi2anat.mat', value: backend.fromItk(mats[0]), invert: true },
    { name: 'anat2std.mat', value: backend.fromItk(mats[1]), invert: true },
    { name: 'atlas2std.mat', value: backend.fromItk(mats[2]), invert: false },
  ];
  const resample = (backend) => backend.resample({ input: ['in.nii.gz', subject.t1w], reference: ['ref.nii.gz', subject.t1w], interpolation: 'Linear', transforms: chain(backend) });
  const [a, g] = await Promise.all([readImage(await resample(ants)), readImage(await resample(greedy))]);
  let diff = 0;
  let signal = 0;
  for (let i = 0; i < a.data.length; i++) {
    diff += Math.abs(a.data[i] - g.data[i]);
    signal += Math.abs(a.data[i]);
  }
  // Linear interpolation of the same map: equal to well under 1 % of the image.
  assert.ok(signal > 0);
  assert.ok(diff / signal < 1e-3, `mean |ANTs - greedy| is ${(100 * diff / signal).toFixed(3)} % of the mean |ANTs|`);
});

test('greedyBackend.affine passes fixedMask in the rigid stage and both masks in the affine stage', async () => {
  const subject = synthetic();
  const calls = [];
  const backend = greedyBackend(async (method, args) => {
    calls.push({ method, dof: args.dof, fixedMask: Boolean(args.fixedMask), movingMask: Boolean(args.movingMask) });
    return '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  });
  await backend.affine({ fixed: subject.t1w, moving: subject.t1w, fixedMask: subject.t1wMask, movingMask: subject.epiMask });
  assert.deepEqual(calls, [
    { method: 'multichannelAffine', dof: 6, fixedMask: true, movingMask: false },
    { method: 'multichannelAffine', dof: 12, fixedMask: true, movingMask: true },
  ]);
});

test('a synthetic subject is corrected with greedy and no ANTs kernel', { timeout: 600_000 }, async () => {
  const subject = synthetic();
  const greedyMethods = [];
  const baseRuntime = await nodeRuntime();
  const runtime = {
    ...baseRuntime,
    spawn: () => assert.fail('registration: greedy started an ANTs kernel'),
    greedy: (method, args, options) => {
      greedyMethods.push(method);
      return baseRuntime.greedy(method, args, options);
    },
  };
  // Greedy skips the prior, so omitting `prior` is accepted.
  const result = await correctSusceptibility({ ...subject, fileName: 'sub-01_dir-AP_dwi.nii.gz', registration: 'greedy', runtime });
  const names = outputNames('sub-01_dir-AP_dwi.nii.gz');
  assert.equal(Object.keys(result.files).length, 10);
  assert.equal(result.provenance.RegistrationBackend, 'greedy');
  assert.equal(result.provenance.Seed, null);
  assert.match(result.provenance.Registration, /greedy-rs/);
  assert.match(result.provenance.SynArguments, /-restrict-deformation 0\.1x1x0\.1/);
  // Only one resliceAffine (field zoom to EPI grid): no unused epiUnionMask resample.
  assert.equal(greedyMethods.filter((m) => m === 'resliceAffine').length, 1);
  const field = await readImage(result.files[names.field]);
  const input = await readImage(subject.dwi);
  const corrected = await readImage(result.files[names.image]);
  const mask = await readImage(subject.epiMask);
  assert.deepEqual([field.dims, field.affine], [input.dims, input.affine]);
  assert.ok(field.data.every(Number.isFinite));

  // Verify the recovered distortion has the right sign and geometrically moves the unwarped
  // mean b0 closer to the undistorted synthetic head (a negated field fails all three checks;
  // geometry rather than raw intensity MAE is checked because syn-fixture.js omits Jacobian scaling).
  const [nx, ny, nz] = input.dims;
  const voxels = nx * ny * nz;
  const head = (x, y, z) => {
    const r = Math.hypot(x / 34, (y - 4) / 40, (z - 6) / 30);
    if (r > 1) return 0;
    if (r > 0.86) return 300;
    return Math.hypot(x / 14, (y - 4) / 18, (z - 6) / 12) < 1 ? 1000 : 600 + 80 * Math.sin(x / 6) * Math.cos(y / 7);
  };
  let anteriorField = 0;
  let anteriorCount = 0;
  let minAnteriorHz = Infinity;
  let truthY = 0;
  let truthW = 0;
  let beforeY = 0;
  let beforeW = 0;
  let afterY = 0;
  let afterW = 0;
  let interBefore = 0;
  let interAfter = 0;
  let nTruth = 0;
  let nBefore = 0;
  let nAfter = 0;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const idx = i + nx * (j + ny * k);
        const [x, y, z] = [39 - 3 * i, 3 * j - 43, 3 * k - 30];
        const v = head(x, y, z);
        const truth = (1800 - v) * (v > 0 ? 1 : 0);
        const before = (input.data[idx] + input.data[4 * voxels + idx]) / 2;
        const after = (corrected.data[idx] + corrected.data[4 * voxels + idx]) / 2;
        const tBrain = truth > 500;
        const bBrain = before > 500;
        const aBrain = after > 500;
        if (tBrain) { truthY += truth * y; truthW += truth; nTruth++; }
        if (bBrain) { beforeY += before * y; beforeW += before; nBefore++; }
        if (aBrain) { afterY += after * y; afterW += after; nAfter++; }
        if (tBrain && bBrain) interBefore++;
        if (tBrain && aBrain) interAfter++;
        if (mask.data[idx] > 0 && y > 10 && Math.abs(z) < 15) {
          anteriorField += field.data[idx];
          if (field.data[idx] < minAnteriorHz) minAnteriorHz = field.data[idx];
          anteriorCount++;
        }
      }
    }
  }
  const meanAnteriorHz = anteriorField / anteriorCount;
  const diceBefore = (2 * interBefore) / (nTruth + nBefore);
  const diceAfter = (2 * interAfter) / (nTruth + nAfter);
  const errBeforeY = Math.abs(beforeY / beforeW - truthY / truthW);
  const errAfterY = Math.abs(afterY / afterW - truthY / truthW);
  // The synthetic DWI shifts the front of the head +4 mm along +j with PE j- and TRT 0.03 s,
  // giving a negative Hz field in topup/sdcflows convention; a negated field flips this sign.
  assert.ok(meanAnteriorHz < -2 && minAnteriorHz < -10, `expected negative anterior field (mean < -2, min < -10 Hz), got mean ${meanAnteriorHz.toFixed(2)} Hz, min ${minAnteriorHz.toFixed(2)} Hz`);
  assert.ok(errAfterY < errBeforeY, `corrected b0 CoM-y error (${errAfterY.toFixed(3)} mm) should beat distorted input (${errBeforeY.toFixed(3)} mm)`);
  assert.ok(diceAfter > diceBefore, `corrected b0 Dice (${diceAfter.toFixed(4)}) should beat distorted input (${diceBefore.toFixed(4)})`);

  await assert.rejects(correctSusceptibility({ ...subject, fileName: 'x_dwi.nii.gz', prior: null, registration: 'fsl', runtime }), /registration must be one of ants, greedy/);
  await assert.rejects(correctSusceptibility({ ...subject, fileName: 'x_dwi.nii.gz', prior: null, registration: 'greedy', runtime: { ...runtime, greedy: undefined } }), /needs runtime\.greedy/);
});

test('greedy keeps geometry consistent when qform and sform disagree', { timeout: 600_000 }, async () => {
  const subject = synthetic();
  // Give the T1w and its mask a scanner-space qform (code 1) and an aligned sform (code 2)
  // shifted 120 mm along X: ITK/greedy would pick qform while readImage picks sform unless
  // greedy.js normalizes the header to the sform frame.
  const withConflictingQform = (gzippedBytes) => {
    const raw = new Uint8Array(gunzipSync(gzippedBytes));
    const view = new DataView(raw.buffer);
    view.setInt16(252, 1, true); // qform_code = scanner
    view.setInt16(254, 2, true); // sform_code = aligned
    view.setFloat32(256, 0, true);
    view.setFloat32(260, 0, true);
    view.setFloat32(264, 0, true);
    view.setFloat32(268, view.getFloat32(292, true) + 120, true); // qoffset_x shifted 120 mm
    view.setFloat32(272, view.getFloat32(308, true), true);
    view.setFloat32(276, view.getFloat32(324, true), true);
    return gzipSync(raw);
  };
  const aligned = alignHeaderToSform(new Uint8Array(gunzipSync(withConflictingQform(subject.t1w))));
  assert.equal(new DataView(aligned.buffer).getInt16(252, true), 0);
  const runtime = { ...(await nodeRuntime()), spawn: () => assert.fail('registration: greedy started an ANTs kernel') };
  const result = await correctSusceptibility({
    ...subject,
    t1w: withConflictingQform(subject.t1w),
    t1wMask: withConflictingQform(subject.t1wMask),
    fileName: 'sub-01_dir-AP_dwi.nii.gz',
    registration: 'greedy',
    runtime,
  });
  const field = await readImage(result.files[outputNames('sub-01_dir-AP_dwi.nii.gz').field]);
  assert.ok(field.data.every(Number.isFinite));
  assert.ok(field.data.some((value) => value < -10), 'recovered the signed distortion despite conflicting qform/sform');
});
