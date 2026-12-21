#!/usr/bin/env node
// Release check for asl-perfusion CLI: verifies self-check and exact pCASL CBF calculation.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { bloodFlowFactor } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/asl-perfusion.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function writeTest3dNiftiGz(dims, fillVal) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(3, 80);
  buf.writeFloatLE(3, 84);
  buf.writeFloatLE(5, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(3, 280);
  buf.writeFloatLE(3, 300);
  buf.writeFloatLE(5, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < n; i += 1) buf.writeFloatLE(fillVal, 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'asl-perfusion-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const dims = [4, 4, 2];
  const ctrlPath = join(work, 'control.nii.gz');
  const lblPath = join(work, 'label.nii.gz');
  const m0Path = join(work, 'm0.nii.gz');
  await Promise.all([
    writeFile(ctrlPath, writeTest3dNiftiGz(dims, 1015)),
    writeFile(lblPath, writeTest3dNiftiGz(dims, 1000)),
    writeFile(m0Path, writeTest3dNiftiGz(dims, 2000)),
  ]);

  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), ctrlPath, lblPath, m0Path, outDir, '--delay', '1500', '--duration', '1600', '--efficiency', '0.72', '--floor', '100', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `asl-perfusion CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const cbfArt = rep.artifacts.find((a) => a.role === 'cbf');
    check(Boolean(cbfArt), 'report includes cbf artifact');
    if (cbfArt) {
      const expected = bloodFlowFactor({ delay: 1500, duration: 1600, bloodT1: 1650, efficiency: 0.72, partition: 0.9 }) * (15 / 2000);
      const got = readNifti4d(await readFile(cbfArt.path)).data[0];
      check(Math.abs(got - expected) < 0.05, `recovered CBF=${got.toFixed(3)} (expected ${expected.toFixed(3)})`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} asl-perfusion CLI checks` : 'PASS asl-perfusion CLI check');
process.exitCode = failures.length ? 1 : 0;
