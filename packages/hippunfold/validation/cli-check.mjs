#!/usr/bin/env node
// Release check for hippunfold CLI: verifies self-check, help, bad-arg rejection,
// and verified offline asset completeness.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/hippunfold.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

const help = spawnSync(command[0], [...command.slice(1), '--help'], { encoding: 'utf8' });
check(help.status === 0, `help exited 0 (got ${help.status})`);

const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
check(sc.status === 0, `self-check exited 0 (got ${sc.status}: ${sc.stderr?.trim() ?? ''})`);
if (sc.status === 0) {
  const scJson = JSON.parse(sc.stdout);
  check(
    scJson.ok === true && scJson.modelsVerified === true && scJson.bundledAssets === 34,
    `self-check ok=${scJson.ok}, modelsVerified=${scJson.modelsVerified}, bundledAssets=${scJson.bundledAssets}`,
  );
}

const badModel = spawnSync(command[0], [...command.slice(1), 'missing.nii.gz', 'out', '--model', 'unknown'], { encoding: 'utf8' });
check(badModel.status !== 0 && /Invalid --model/.test(badModel.stderr), 'invalid --model rejected');

console.log(failures.length ? `FAIL ${failures.length} hippunfold CLI checks` : 'PASS hippunfold CLI check');
process.exitCode = failures.length ? 1 : 0;
