#!/usr/bin/env node
// Release check for aria-report CLI: verifies self-check, help, bad-arg rejection,
// and offline SHIVA-CMB + SynthStrip inference on a small synthetic 3D T2*-GRE phantom.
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
  : [process.execPath, fileURLToPath(new URL('../bin/aria-report.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function makeSyntheticBrainNiftiGz() {
  // 48x48x48 at 3 mm isotropic (144 mm FOV) with a bright ellipsoid foreground.
  const nx = 48;
  const ny = 48;
  const nz = 48;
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
  buf.writeFloatLE(3, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(3, 280);
  buf.writeFloatLE(-72, 292);
  buf.writeFloatLE(3, 300);
  buf.writeFloatLE(-72, 308);
  buf.writeFloatLE(3, 320);
  buf.writeFloatLE(-72, 324);
  buf.write('n+1\0', 344, 'latin1');
  for (let z = 0; z < nz; z += 1) {
    const dz = (z - 24) / 14;
    for (let y = 0; y < ny; y += 1) {
      const dy = (y - 24) / 16;
      for (let x = 0; x < nx; x += 1) {
        const dx = (x - 24) / 13;
        const r2 = dx * dx + dy * dy + dz * dz;
        const val = r2 <= 1 ? 400 + 80 * (1 - r2) : 0;
        buf.writeFloatLE(val, 352 + (x + nx * (y + ny * z)) * 4);
      }
    }
  }
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'aria-report-check-'));
try {
  const help = spawnSync(command[0], [...command.slice(1), '--help'], { encoding: 'utf8' });
  check(help.status === 0, `help exited 0 (got ${help.status})`);

  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status}: ${sc.stderr?.trim() ?? ''})`);
  if (sc.status === 0) {
    const scJson = JSON.parse(sc.stdout);
    check(
      scJson.ok === true && scJson.modelsVerified === true && scJson.assets === 10,
      `self-check ok=${scJson.ok}, modelsVerified=${scJson.modelsVerified}, assets=${scJson.assets}`,
    );
  }

  const bad = spawnSync(command[0], [...command.slice(1), join(work, 'missing-in')], { encoding: 'utf8' });
  check(bad.status !== 0, 'missing inputs rejected with non-zero exit');

  const hemoPath = join(work, 'sub-test_T2starw.nii.gz');
  await writeFile(hemoPath, makeSyntheticBrainNiftiGz());
  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), outDir, '--hemo', hemoPath, '--cmb-folds', '1', '--no-mni', '--threads', '2', '--report', repPath],
    { encoding: 'utf8', timeout: 10 * 60 * 1000 },
  );
  check(run.status === 0, `aria-report CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const roles = new Set(rep.artifacts.map((a) => a.role));
    check(
      roles.has('cmbLabelMask') && roles.has('cmbProbMap') && roles.has('reportJson') && roles.has('summaryTsv'),
      'report includes cmbLabelMask, cmbProbMap, reportJson, and summaryTsv artifacts',
    );
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} aria-report CLI checks` : 'PASS aria-report CLI check');
process.exitCode = failures.length ? 1 : 0;
