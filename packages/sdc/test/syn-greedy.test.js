// The greedy backend's pieces (src/syn/greedy.js) that need no registration: the prior's ITK
// matrix in greedy's form, the centre-of-mass start, and the Laplacian.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeMatTransform } from '@neurodesk/hmc-registration/mat';
import { centreOfMass, gaussianLaplacian, matToGreedyMatrix } from '../src/syn/greedy.js';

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

test('a synthetic subject is corrected with greedy and no ANTs kernel', { timeout: 600_000 }, async () => {
  const subject = synthetic();
  const runtime = { ...(await nodeRuntime()), spawn: () => assert.fail('registration: greedy started an ANTs kernel') };
  const result = await correctSusceptibility({ ...subject, fileName: 'sub-01_dir-AP_dwi.nii.gz', prior: null, registration: 'greedy', runtime });
  const names = outputNames('sub-01_dir-AP_dwi.nii.gz');
  assert.equal(Object.keys(result.files).length, 10);
  assert.equal(result.provenance.RegistrationBackend, 'greedy');
  assert.equal(result.provenance.Seed, null);
  assert.match(result.provenance.Registration, /greedy-rs/);
  assert.match(result.provenance.SynArguments, /-restrict-deformation 0\.1x1x0\.1/);
  const field = await readImage(result.files[names.field]);
  const input = await readImage(subject.dwi);
  assert.deepEqual([field.dims, field.affine], [input.dims, input.affine]);
  assert.ok(field.data.every(Number.isFinite));
  assert.ok(field.data.some((value) => Math.abs(value) > 1), 'the synthetic stretch gives a field');
  await assert.rejects(correctSusceptibility({ ...subject, fileName: 'x_dwi.nii.gz', prior: null, registration: 'fsl', runtime }), /registration must be one of ants, greedy/);
  await assert.rejects(correctSusceptibility({ ...subject, fileName: 'x_dwi.nii.gz', prior: null, registration: 'greedy', runtime: { ...runtime, greedy: undefined } }), /needs runtime\.greedy/);
});
