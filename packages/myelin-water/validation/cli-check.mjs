#!/usr/bin/env node
// Release check for myelin-water CLI: verifies self-check and analytic EPG two-pool MWF recovery.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { epgDecayCurve } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/myelin-water.js', import.meta.url))];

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
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'myelin-water-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const nTE = 32;
  const te = 10;
  const dims = [2, 2, 2];
  const n = 8;
  const cMw = epgDecayCurve(nTE, 180, te, 20, 1000);
  const cIe = epgDecayCurve(nTE, 180, te, 80, 1000);
  const data = new Float32Array(n * nTE);
  for (let e = 0; e < nTE; e += 1) {
    data.fill(1000 * (0.15 * cMw[e] + 0.85 * cIe[e]), e * n, (e + 1) * n);
  }
  const imgPath = join(work, 'met2_phantom.nii.gz');
  await writeFile(imgPath, writeTest4dNiftiGz(dims, nTE, data));

  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), imgPath, outDir, '--echo-spacing', '10', '--model', 'epg', '--flip-angle-mode', 'optimize', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `myelin-water exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    check(rep.schemaVersion === 1 && rep.app === 'myelin-water' && rep.operation === 'analyze', 'report includes standard scanner envelope');
    const mwfArt = rep.artifacts.find((a) => a.role === 'mwf_pct');
    check(Boolean(mwfArt), 'report includes mwf_pct');
    if (mwfArt) {
      const mwfVal = readNifti4d(await readFile(mwfArt.path)).data[0];
      check(Math.abs(mwfVal - 15.0) < 3.0, `recovered MWF=${mwfVal.toFixed(2)}% (expected ~15%)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} myelin-water CLI checks` : 'PASS myelin-water CLI check');
process.exitCode = failures.length ? 1 : 0;
