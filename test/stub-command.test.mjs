import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { stubCommand } from '../test-utils/stub-command.mjs';

test('a stubbed command runs instead of the installed one, with its arguments, output and exit status', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'stub-command-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Every machine that runs the tests has a real git.
  assert.match(execFileSync('git', ['--version'], { encoding: 'utf8' }), /^git version/);
  const env = { ...process.env, ...stubCommand(directory, 'git', `
    setImmediate(() => {
      console.log(JSON.stringify(process.argv.slice(2)));
      process.exitCode = 7;
    });
  `) };
  const args = ['workflow', 'run', '--ref', 'tool-v1', '-f', 'sign=true', 'two words', 'repos/a/b?page=1&x="y"'];
  const direct = spawnSync('git', args, { env, encoding: 'utf8' });
  assert.equal(direct.status, 7, direct.stderr);
  assert.deepEqual(JSON.parse(direct.stdout), args);
  const pathArgument = spawnSync('git', ['repos/a/b'], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(pathArgument.stdout), ['repos/a/b']);
  // The scripts under test are Node processes that start the command themselves.
  const nested = spawnSync(process.execPath, ['-e', `
    const { status, stdout } = require('node:child_process').spawnSync('git', ['status'], { encoding: 'utf8' });
    console.log(status, stdout);
  `], { env, encoding: 'utf8' });
  assert.equal(nested.stdout.trim(), '7 ["status"]', nested.stderr);
});

test('a stand-in that PATH cannot reach is refused, and gh is signed out', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'stub-command-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.throws(() => stubCommand(join(directory, `semi${delimiter}colon`), 'gh', ''), /Cannot put .* on PATH/);
  const { GH_CONFIG_DIR, GH_HOST, GH_TOKEN, GITHUB_TOKEN } = stubCommand(directory, 'gh', '');
  assert.deepEqual({ GH_CONFIG_DIR, GH_HOST, GH_TOKEN, GITHUB_TOKEN }, { GH_CONFIG_DIR: directory, GH_HOST: 'invalid.localhost', GH_TOKEN: '', GITHUB_TOKEN: '' });
});
