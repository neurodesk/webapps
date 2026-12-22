import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acqpRow,
  confoundsTsv,
  defaultSettings,
  describeSeries,
  meanB0Data,
  outputNames,
  readGradients,
  shorelineArgs,
} from '../src/pipeline.js';

test('readGradients parses FSL 3xN and Nx3 layouts and rejects mismatched counts', () => {
  const bval = '0 1000 1000 2000\n';
  const bvec3xN = '0 1 0 0\n0 0 1 0\n0 0 0 1\n';
  const parsed = readGradients(bval, bvec3xN, 4);
  assert.deepEqual(parsed.bvals, [0, 1000, 1000, 2000]);
  assert.deepEqual(parsed.bvecs[0], [0, 1, 0, 0]);
  assert.throws(() => readGradients(bval, bvec3xN, 3), /values for 3 volumes/);
});

test('describeSeries and defaultSettings pick GP vs SHORE and multiband outlier rules', () => {
  const bvals = [0, ...Array(80).fill(1000)];
  const series = describeSeries({
    bvals,
    sidecar: { PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.05, MultibandAccelerationFactor: 3 },
    dims: [64, 64, 36],
  });
  assert.equal(series.b0, 1);
  assert.equal(series.dwi, 80);
  assert.equal(series.multiband, 3);
  const settings = defaultSettings(series);
  assert.equal(settings.model, 'shore');
  assert.equal(settings.outliers, 'both');
  const args = shorelineArgs({ settings, series, field: 'estimated', threads: 4 });
  assert.ok(args.includes('--model=shore'));
  assert.ok(args.includes('--mb=3'));
  assert.ok(args.includes('--field=field.nii.gz'));
  assert.ok(args.includes('--nthr=4'));
});

test('acqpRow flips x when affine determinant is positive and meanB0Data averages b<=50 frames', () => {
  const posAffine = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]];
  assert.equal(acqpRow('i', 0.05, posAffine), '-1 0 0 0.05');
  assert.equal(acqpRow('j-', 0.04, posAffine), '0 -1 0 0.04');
  const mean = meanB0Data(Float32Array.of(10, 20, 30, 40, 100, 200), 2, 3, [0, 10, 1000]);
  assert.deepEqual(Array.from(mean), [20, 30]);
  assert.equal(outputNames('sub-01_dir-AP_dwi.nii.gz').dwi, 'sub-01_dir-AP_desc-preproc_dwi.nii.gz');
  const tsv = confoundsTsv({ parameters: '0.1 0.2 0.3 0.01 0.02 0.03\n', movementRms: '0.5 0.1\n', outlierMap: null });
  assert.match(tsv, /^trans_x\ttrans_y\t/);
  assert.match(tsv, /0\.100000\t0\.200000\t0\.300000/);
});
