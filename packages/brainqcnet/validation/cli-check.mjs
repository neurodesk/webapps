#!/usr/bin/env node
// Release check for brainqcnet CLI: verifies self-check and offline ONNX inference on a small synthetic T1w volume.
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
  : [process.execPath, fileURLToPath(new URL('../bin/brainqcnet.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function makeTinyT1NiftiGz() {
  // 10x10x10 synthetic positive foreground sphere (30 slices total -> fast CPU check, valid for areas=3)
  const nx = 10;
  const ny = 10;
  const nz = 10;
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
  for (let z = 1; z < 9; z += 1) {
    for (let y = 1; y < 9; y += 1) {
      for (let x = 1; x < 9; x += 1) {
        const idx = x + nx * (y + ny * z);
        buf.writeFloatLE(100 + x * 5 + y * 3 + z * 2, 352 + idx * 4);
      }
    }
  }
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'brainqcnet-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status}: ${sc.stderr?.trim() ?? ''})`);
  if (sc.status === 0) {
    const scJson = JSON.parse(sc.stdout);
    check(scJson.ok === true && scJson.modelPresent === true, `self-check reports ok=${scJson.ok}, modelPresent=${scJson.modelPresent}`);
  }

  const inPath = join(work, 'sub-test_T1w.nii.gz');
  await writeFile(inPath, makeTinyT1NiftiGz());
  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), inPath, outDir, '--method', 'percentage', '--areas', '3', '--threads', '2', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `brainqcnet CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const roles = new Set(rep.artifacts.map((a) => a.role));
    check(roles.has('map') && roles.has('summary') && roles.has('table'), 'report includes map, summary, and table artifacts');
    check(rep.summary.total_slices === 24, `classified 24 cropped slices (got ${rep.summary.total_slices})`);
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} brainqcnet CLI checks` : 'PASS brainqcnet CLI check');
process.exitCode = failures.length ? 1 : 0;
