import assert from 'node:assert/strict';
import test from 'node:test';
import { relionCommand, validateRelionSpec } from '../src/spec.js';
import { compareReference } from '../validation/compare-reference.mjs';
import { checkTutorialFsc, checkTutorialMap, tutorialMotion } from '../validation/tutorial.mjs';
import { CPU_PROFILE, GPU_PROFILE, PROJECT } from './gui-cases.js';

test('reference comparison preserves job dependencies and only tolerates observed count variability', () => {
  const launch = { mpiRanks: 1, threads: 1, gpus: 0 };
  const counts = { movies: 24, micrographs: 24, ctfMicrographs: 24, extracted: 5740 };
  const environment = { relion: 'RELION version: 5.1.1', profile: { cpus: 9, gpus: 1 } };
  const reference = {
    ...environment,
    jobs: [
      { command: 'select', directory: 'Select/job007', ...launch, lines: ['relion_class_ranker --o Select/job007/'] },
      { command: 'initialmodel', directory: 'InitialModel/job008', ...launch,
        lines: ['`which relion_refine` --i Select/job007/particles.star --o InitialModel/job008/run --gpu ""'] },
    ],
    frontEnd: [counts, { ...counts, extracted: 5738 }],
    tolerances: { movies: 1, extracted: 3, resolutionAngstrom: 0.23 },
    reconstruction: { rankerThreshold: 0.25, finalResolution: 7.08 },
  };
  const input = ['relion_refine', '--i', 'Select/job017/particles.star', '--o', 'InitialModel/job019/run', '--gpu', ''];
  const run = {
    ...environment,
    jobs: [
      { command: 'select', directory: 'Select/job017', launch, reused: false, spec: { options: { mode: 'ranker', minScore: 0.25 } },
        steps: [{ argv: ['relion_class_ranker', '--o', 'Select/job017/'] }] },
      { command: 'select', directory: 'Select/job018', spec: { options: { mode: 'classes' } } },
      { command: 'initialmodel', directory: 'InitialModel/job019', launch, reused: false, steps: [{ argv: input }] },
    ],
    counts: { ...counts, extracted: 5737, classesModeMatchesRanker: true, fsc: { finalResolution: 7.308 } },
  };
  compareReference(run, reference);
  for (const change of [{ movies: 23 }, { extracted: 5736 }, { fsc: { finalResolution: 7.55 } }]) {
    assert.throws(() => compareReference({ ...run, counts: { ...run.counts, ...change } }, reference), /expected/);
  }
  input[2] = 'Select/job018/particles.star';
  assert.throws(() => compareReference(run, reference), /InitialModel\/job019/);
});

test('the tutorial corrects the movies with the original gain orientation', () => {
  const spec = {
    tool: 'relion',
    project: PROJECT,
    command: 'motioncorr',
    inputs: { movies: 'Import/job001/movies.star', ...tutorialMotion.inputs },
    options: tutorialMotion.options,
  };
  for (const profile of [CPU_PROFILE, GPU_PROFILE]) {
    const job = validateRelionSpec(spec, { parts: [], profile });
    const { args } = relionCommand(job, { directory: 'MotionCorr/job002', profile });
    const gain = args.indexOf('--gainref');
    assert.deepEqual(args.slice(gain, gain + 6), [
      '--gainref', '/data/examples/relion-tutorial/Movies/gain.mrc', '--gain_rot', '0', '--gain_flip', '0',
    ]);
  }
});

function ellipsoid(rx, ry, rz) {
  const buffer = new ArrayBuffer(1024 + 64 ** 3 * 4);
  const header = new DataView(buffer);
  for (const offset of [0, 4, 8, 28, 32, 36]) header.setInt32(offset, 64, true);
  header.setInt32(12, 2, true);
  header.setFloat32(40, 64 * 3.54, true);
  const data = new Float32Array(buffer, 1024);
  for (let z = -rz; z <= rz; z++) {
    for (let y = -ry; y <= ry; y++) {
      for (let x = -rx; x <= rx; x++) {
        if ((x / rx) ** 2 + (y / ry) ** 2 + (z / rz) ** 2 <= 1) {
          data[((z + 32) * 64 + y + 32) * 64 + x + 32] = 1;
        }
      }
    }
  }
  return buffer;
}

test('the D2 map check detects collapse along any axis and rejects unusable density', () => {
  const map = ellipsoid(12, 24, 19);
  assert.ok(Math.abs(checkTutorialMap(map) - 0.5) < 0.01);
  for (const radii of [[5, 19, 24], [24, 5, 19], [19, 24, 5]]) {
    assert.throws(() => checkTutorialMap(ellipsoid(...radii)), /Flattened/);
  }
  const data = new Float32Array(map, 1024);
  data[0] = NaN;
  assert.throws(() => checkTutorialMap(map), /density/);
  data.fill(0);
  assert.throws(() => checkTutorialMap(map), /density/);
});

function star(crossing, randomised, resolution) {
  const rows = Array.from({ length: 33 }, (_, i) =>
    `${i / (64 * 3.54)} ${i < crossing ? 0.8 : 0.12} ${i < 10 ? 1 : randomised}`);
  return `data_general
_rlnFinalResolution ${resolution}
data_fsc
loop_
_rlnResolution #1
_rlnFourierShellCorrelationCorrected #2
_rlnCorrectedFourierShellCorrelationPhaseRandomizedMaskedMaps #3
${rows.join('\n')}`;
}

test('FSC checks distinguish a crossing from a sampling-limited map and catch mask artefacts', () => {
  assert.equal(checkTutorialFsc(star(26, 0.02, 9.0624)).samplingLimited, false);
  assert.equal(checkTutorialFsc(star(33, 0.03, 7.08)).samplingLimited, true);
  assert.throws(() => checkTutorialFsc(star(18, 0.02, 12.5867)), /Poor tutorial FSC/);
  assert.throws(() => checkTutorialFsc(star(26, 0.25, 9.0624)), /Poor tutorial FSC/);
  assert.throws(() => checkTutorialFsc(star(33, 'nan', 7.08)), /phase-randomised/);
  assert.throws(() => checkTutorialFsc(star(33, 0.02, 9.0624)), /disagrees/);
  assert.throws(() => checkTutorialFsc(star(33, 0.02, 7.08).replace(/\n[^\n]+$/, '')), /incomplete/);
});
