#!/usr/bin/env node
// Runs a deface command line on the app's pinned example with every case in browser-reference.json
// and holds its files to what the web app's pipeline wrote in Chromium. The browser ran niimath's
// vendored WebAssembly in its worker and MindGrab's published wrapper on its CPU backend; the
// command line runs the same builds through the Node drivers. niimath's output must be the
// browser's byte for byte. A MindGrab mask must reach Dice 0.99 with the browser's
// (downloaded from the pinned dataset), and when it is the browser's exactly, so must the defaced image.
// The example with empty slices below it (case cropped) must lose slices and keep the rest in place,
// and the example cut off near the eyes (case refused-cut) must fail and leave no file.
//
//   node validation/cli-check.mjs [--executable PATH] [--only CASE,...]
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { REFERENCE_URL, dice, exampleInput, exampleWithSlices, measureOutputs, readNifti, referenceMask, unpackMask } from './cases.mjs';

const MINIMUM_DICE = 0.99;
const { values } = parseArgs({ options: { executable: { type: 'string' }, only: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/deface.js', import.meta.url))];
const only = values.only ? new Set(values.only.split(',')) : null;
const reference = JSON.parse(await readFile(REFERENCE_URL, 'utf8'));

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

async function files(directory) {
  const map = new Map();
  for (const name of (await readdir(directory)).sort()) map.set(name, new Uint8Array(await readFile(join(directory, name))));
  return map;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Source checks keep downloaded templates outside HOME. Archive checks leave the default to
// the launcher, which uses its bundled models while preserving explicit directory overrides.
const work = await mkdtemp(join(tmpdir(), 'deface-cli-check-'));
const env = { ...process.env };
if (!values.executable) env.NEURODESK_DEFACE_MODEL_DIR ??= join(tmpdir(), 'neurodesk-deface-validation', 'templates');
try {
  const example = await exampleInput();
  for (const [id, expected] of Object.entries(reference.cases)) {
    if (only && !only.has(id)) continue;
    const output = join(work, id);
    const started = Date.now();
    const run = spawnSync(command[0], [...command.slice(1), example.path, output, '--method', expected.method], { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
    if (run.error) throw run.error;
    if (run.status !== 0) {
      check(false, `${id}: ${command.join(' ')} --method ${expected.method} exited with ${run.status}: ${run.stderr.trim()}`);
      continue;
    }
    const report = JSON.parse(run.stdout);
    console.log(`INFO ${id}: ${((Date.now() - started) / 1000).toFixed(1)} s, browser ${expected.seconds} s, ${JSON.stringify(report.provenance)}`);
    check(report.provenance.method === expected.method, `${id}: provenance names method ${report.provenance.method}`);
    const { brainOverlap, brainShift } = report.provenance.faceCheck;
    check(brainOverlap > 0.94 && Math.abs(brainShift) <= 3, `${id}: the brain that MindGrab finds has Dice ${brainOverlap.toFixed(3)} with the template's and ends ${brainShift} mm from it`);
    const written = await files(output);
    const measured = measureOutputs(written);
    check(same(measured.files, expected.files), `${id}: outputs ${measured.files.join(', ')}`);
    const { nonzero, ...grid } = measured.image;
    const { nonzero: expectedNonzero, ...expectedGrid } = expected.image;
    check(same(grid, expectedGrid), `${id}: defaced.nii grid, datatype and header equal the browser's (${grid.dims.join(' x ')})`);
    console.log(`INFO ${id}: ${nonzero} nonzero voxels kept, browser ${expectedNonzero}`);
    if (!expected.mask) {
      check(measured.sha256['defaced.nii'] === expected.sha256['defaced.nii'], `${id}: defaced.nii identical to the browser's (${measured.sha256['defaced.nii'].slice(0, 16)})`);
      continue;
    }
    const mindgrab = report.provenance.mindgrab ?? {};
    check(mindgrab.version === reference.mindgrab && mindgrab.backend === 'cpu', `${id}: MindGrab ${mindgrab.version} on ${mindgrab.backend}, browser ${reference.mindgrab} on ${reference.backend}`);
    if (!measured.mask) {
      check(false, `${id}: brain-mask.nii missing`);
      continue;
    }
    check(same(measured.mask.dims, expected.mask.dims) && measured.mask.headerSha256 === expected.mask.headerSha256, `${id}: brain-mask.nii grid and header equal the browser's (${measured.mask.dims.join(' x ')})`);
    const mask = readNifti(written.get('brain-mask.nii')).values;
    const { dice: overlap, differing } = dice(mask, unpackMask(await referenceMask(expected.maskReference), mask.length));
    check(overlap >= MINIMUM_DICE, `${id}: brain-mask.nii Dice ${overlap.toFixed(6)} >= ${MINIMUM_DICE} with the browser's mask (${differing} voxels differ, ${measured.mask.voxels} in the mask, browser ${expected.mask.voxels})`);
    if (measured.sha256['brain-mask.nii'] === expected.sha256['brain-mask.nii']) {
      check(measured.sha256['defaced.nii'] === expected.sha256['defaced.nii'], `${id}: with the browser's mask, defaced.nii is identical to the browser's (${measured.sha256['defaced.nii'].slice(0, 16)})`);
    }
  }
  const runOn = async (id, slices, args) => {
    const input = join(work, `${id}.nii`);
    const bytes = exampleWithSlices(example, slices);
    await writeFile(input, bytes);
    const run = spawnSync(command[0], [...command.slice(1), input, join(work, id), ...args], { encoding: 'utf8', env });
    if (run.error) throw run.error;
    return { ...run, before: readNifti(bytes), message: run.stderr.trim().split('\n').at(-1) };
  };
  if (!only || only.has('cropped')) {
    const { status, stdout, before, message } = await runOn('cropped', 50, ['--method', 'allineate_robustfov']);
    check(status === 0, `cropped: exit ${status}: ${message}`);
    if (status === 0) {
      const after = readNifti(await readFile(join(work, 'cropped', 'defaced.nii')));
      const [nx, ny, nz] = after.dims;
      check(nx === before.dims[0] && ny === before.dims[1] && nz < before.dims[2], `cropped: grid ${before.dims.join(' x ')} became ${after.dims.join(' x ')}`);
      const removed = (after.affine[2][3] - before.affine[2][3]) / before.affine[2][2];
      const expectedAffine = before.affine.map((row) => [...row.slice(0, 3), row[3] + row[2] * removed]);
      const largest = Math.max(...after.affine.flatMap((row, i) => row.map((value, j) => Math.abs(value - expectedAffine[i][j]))));
      check(Math.abs(removed - Math.round(removed)) < 1e-3 && largest < 1e-3, `cropped: the image starts ${removed.toFixed(3)} slices higher and is not moved or turned otherwise (${largest} mm)`);
      const first = nx * ny * Math.round(removed);
      let moved = 0;
      let all = 0;
      let kept = 0;
      after.values.forEach((value, n) => {
        const original = before.values[n + first];
        all += original !== 0;
        kept += value !== 0;
        moved += value !== 0 && value !== original;
      });
      check(moved === 0, `cropped: ${moved} voxels differ from the input at the same place`);
      check(kept > 0.4 * all && kept < 0.9 * all, `cropped: ${((100 * kept) / all).toFixed(1)} % of the voxels are kept, neither all nor hardly any`);
      const { faceCheck, warnings } = JSON.parse(stdout).provenance;
      check(!warnings?.length, `cropped: no unexpected tissue warning (${warnings?.join(' ') || 'none'})`);
      const { eyesLeft, faceLeft } = faceCheck;
      check(Math.max(...eyesLeft, faceLeft) < 0.05, `cropped: the eyes and the face are gone (${[...eyesLeft, faceLeft].map((left) => left.toFixed(3)).join(', ')} left)`);
    }
  }
  if (!only || only.has('refused-cut')) {
    const { status, message } = await runOn('refused-cut', -45, []);
    check(status === 1 && message.startsWith('Not defaced: '), `refused-cut: a scan that ends near the eyes is refused (exit ${status}: ${message})`);
    check(!(await readdir(work)).includes('refused-cut'), 'refused-cut: nothing is written');
    const skipped = await runOn('refused-cut', -45, ['--skip-face-check']);
    check(skipped.status === 0 && !('faceCheck' in JSON.parse(skipped.stdout).provenance), `refused-cut: --skip-face-check ends without an error (exit ${skipped.status}: ${skipped.message})`);
    if (skipped.status === 0) {
      const written = readNifti(await readFile(join(work, 'refused-cut', 'defaced.nii')));
      check(same(written.dims, skipped.before.dims) && same(written.affine, skipped.before.affine), `refused-cut: --skip-face-check writes defaced.nii (${written.dims.join(' x ')})`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
console.log(failures.length ? `FAIL ${failures.length} deface command-line checks` : 'PASS deface command line matches the web app');
process.exitCode = failures.length ? 1 : 0;
