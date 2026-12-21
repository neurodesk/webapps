#!/usr/bin/env node
// Release check for laynii CLI: verifies self-check and LN2_LAYERS + LN2_PROFILE on a synthetic rim.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/laynii.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function makeSlabNiftiGz(mode) {
  const nx = 16;
  const ny = 16;
  const nz = 12;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(2, 70);
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let z = 2; z <= 9; z += 1) {
    const val = mode === 'rim' ? (z === 2 ? 1 : z === 9 ? 2 : 3) : z * 10;
    for (let y = 2; y < ny - 2; y += 1) {
      for (let x = 2; x < nx - 2; x += 1) {
        buf[352 + x + nx * (y + ny * z)] = val;
      }
    }
  }
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'laynii-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const rimPath = join(work, 'rim.nii.gz');
  const sigPath = join(work, 'signal.nii.gz');
  await Promise.all([
    writeFile(rimPath, makeSlabNiftiGz('rim')),
    writeFile(sigPath, makeSlabNiftiGz('signal')),
  ]);
  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), rimPath, outDir, '--signal', sigPath, '--nr-layers', '3', '--equivol', '--thickness', '--iter-smooth', '5', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `laynii CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const roles = new Set(rep.artifacts.map((a) => a.role));
    check(roles.has('layers_equidist'), 'report includes layers_equidist');
    check(roles.has('layers_equivol'), 'report includes layers_equivol');
    check(roles.has('thickness'), 'report includes thickness');
    check(roles.has('profile'), 'report includes laminar profile CSV');
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} laynii CLI checks` : 'PASS laynii CLI check');
process.exitCode = failures.length ? 1 : 0;
