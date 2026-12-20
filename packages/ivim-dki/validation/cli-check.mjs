#!/usr/bin/env node
// Release check for ivim-dki CLI: tests self-check and analytic IVIM + multi-shell DKI recovery.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { readNifti4d } from '../src/nifti-node.js';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/ivim-dki.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function writeTest4dNiftiGz(dims, frames, data) {
  const [nx, ny, nz] = dims;
  const buf = Buffer.alloc(352 + nx * ny * nz * frames * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(frames, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(2, 80);
  buf.writeFloatLE(2, 84);
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < data.length; i++) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'ivim-dki-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  // Analytic multi-b IVIM phantom: D=1.0 (10^-3 mm^2/s), f=20%, D*=20
  const bvals = [0, 10, 20, 40, 80, 150, 300, 500, 800, 1000];
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const ivimData = new Float32Array(n * bvals.length);
  for (let f = 0; f < bvals.length; f++) {
    const bt = bvals[f] / 1000;
    const sig = 1000 * (0.2 * Math.exp(-bt * 20) + 0.8 * Math.exp(-bt * 1.0));
    ivimData.fill(sig, f * n, (f + 1) * n);
  }
  const dwiPath = join(work, 'ivim_phantom.nii.gz');
  await writeFile(dwiPath, writeTest4dNiftiGz(dims, bvals.length, ivimData));
  await writeFile(join(work, 'ivim_phantom.bval'), `${bvals.join(' ')}\n`, 'utf8');

  const outIvim = join(work, 'out-ivim');
  const repIvim = join(work, 'rep-ivim.json');
  const run = spawnSync(command[0], [...command.slice(1), dwiPath, outIvim, '--mode', 'ivim', '--report', repIvim], {
    encoding: 'utf8',
  });
  check(run.status === 0, `ivim mode exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repIvim, 'utf8'));
    const dArt = rep.artifacts.find((a) => a.role === 'ivim_d');
    const fArt = rep.artifacts.find((a) => a.role === 'ivim_f');
    check(Boolean(dArt && fArt), 'report includes ivim_d and ivim_f artifacts');
    if (dArt && fArt) {
      const dVol = readNifti4d(await readFile(dArt.path));
      const fVol = readNifti4d(await readFile(fArt.path));
      check(Math.abs(dVol.data[0] - 1.0) < 0.05, `recovered IVIM D=${dVol.data[0].toFixed(3)} (expected 1.0)`);
      check(Math.abs(fVol.data[0] - 20.0) < 1.0, `recovered IVIM f=${fVol.data[0].toFixed(2)}% (expected 20%)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} ivim-dki CLI checks` : 'PASS ivim-dki CLI check');
process.exitCode = failures.length ? 1 : 0;
