#!/usr/bin/env node
// Runs an sdc command line on every case in browser-reference.json and holds its files to what the
// SyN-SDC pipeline wrote in Chromium on the web app's browser runtimes (browser-reference.mjs).
// Both run the same WebAssembly kernels single-threaded with a fixed seed, so every output must be
// the same byte for byte; .nii.gz outputs are compared decompressed, because Node's zlib and the
// browser's CompressionStream may compress the same image differently.
//
//   node validation/cli-check.mjs [--executable PATH]
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { CASES, REFERENCE_URL, compareOutputs, measureOutputs, writeCaseInputs } from './cases.mjs';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/sdc.js', import.meta.url))];
const reference = JSON.parse(await readFile(REFERENCE_URL, 'utf8'));

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

// The release check runs with an empty home that must stay empty, so everything goes under the temporary directory.
const work = await mkdtemp(join(tmpdir(), 'sdc-cli-check-'));
try {
  for (const item of CASES) {
    const expected = reference.cases[item.id];
    if (!expected) throw new Error(`browser-reference.json has no ${item.id} case.`);
    const { dwi, t1w } = await writeCaseInputs(work);
    const output = join(work, item.id);
    const started = Date.now();
    const run = spawnSync(command[0], [...command.slice(1), dwi, output, '--t1w', t1w, ...(item.prior ? [] : ['--no-prior'])], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (run.error) throw run.error;
    if (run.status !== 0) {
      check(false, `${item.id}: ${command.join(' ')} exited with ${run.status}: ${run.stderr.trim()}`);
      continue;
    }
    const report = JSON.parse(run.stdout);
    console.log(`INFO ${item.id}: ${((Date.now() - started) / 1000).toFixed(1)} s, browser ${expected.seconds} s`);
    check(report.provenance.DwiMask.startsWith('MindGrab') && report.provenance.T1wMask.startsWith('MindGrab'), `${item.id}: both masks from MindGrab`);
    const files = new Map();
    for (const name of await readdir(output)) files.set(name, new Uint8Array(await readFile(join(output, name))));
    for (const [passed, line] of compareOutputs(measureOutputs(files), expected.sha256)) check(passed, `${item.id}: ${line}`);
  }

  // Verify the scanner-bound `sdc pyhysco` subcommand end-to-end on a synthetic reverse-PE pair.
  const pyDir = join(work, 'pyhysco-check');
  const dims = [16, 16, 8];
  const [nx, ny, nz] = dims;
  const img1 = new Float32Array(nx * ny * nz);
  const img2 = new Float32Array(nx * ny * nz);
  for (let z = 2; z < nz - 2; z++) {
    for (let y = 3; y < ny - 3; y++) {
      for (let x = 3; x < nx - 3; x++) {
        const v = 500 * Math.exp(-((x - 8) ** 2 + (y - 8) ** 2) / 18);
        img1[x + nx * (y + ny * z)] = v;
        img2[x + nx * (Math.min(ny - 1, y + 1) + ny * z)] = v;
      }
    }
  }
  const affine = [[2, 0, 0, -16], [0, 2, 0, -16], [0, 0, 2, -8], [0, 0, 0, 1]];
  const apPath = join(work, 'ep2d_AP.nii.gz');
  const paPath = join(work, 'ep2d_PA.nii.gz');
  const pyReport = join(work, 'pyhysco-report.json');
  await writeFile(apPath, gzipSync(writeNiftiVolume({ data: img1, dims, affine }, 'AP')));
  await writeFile(paPath, gzipSync(writeNiftiVolume({ data: img2, dims, affine }, 'PA')));
  await writeFile(join(work, 'ep2d_AP.json'), JSON.stringify({ PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.05 }));
  await writeFile(join(work, 'ep2d_PA.json'), JSON.stringify({ PhaseEncodingDirection: 'j', TotalReadoutTime: 0.05 }));
  const pyRun = spawnSync(
    command[0],
    [...command.slice(1), 'pyhysco', apPath, paPath, pyDir, '--pe-dir', 'auto', '--single-volume', '--report', pyReport],
    { encoding: 'utf8' },
  );
  check(pyRun.status === 0, `pyhysco exited 0 (got ${pyRun.status}: ${pyRun.stderr?.trim() ?? ''})`);
  if (pyRun.status === 0) {
    const rep = JSON.parse(await readFile(pyReport, 'utf8'));
    const roles = new Set((rep.artifacts ?? []).map((a) => a.role));
    check(roles.has('corrected1') && roles.has('corrected2') && roles.has('field'), 'pyhysco report includes corrected1, corrected2, and field');
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
console.log(failures.length ? `FAIL ${failures.length} sdc command-line checks` : 'PASS sdc command line matches the web app');
process.exitCode = failures.length ? 1 : 0;
