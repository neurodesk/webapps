import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { agenticCatalog } from '../test-utils/agentic-catalog.mjs';

const ci = YAML.parse(await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const builder = YAML.parse(await readFile(new URL('../.github/actions/build-composite/action.yml', import.meta.url), 'utf8')).runs;
const unpackAction = YAML.parse(await readFile(new URL('../.github/actions/composite-site/action.yml', import.meta.url), 'utf8'));
const site = ci.jobs['composite-site'];
const job = ci.jobs['agent-interactions'];
const agentReady = site.steps.find(step => step.id === 'agent-site');
const packageSite = builder.steps.find(step => step.name === 'Package the built site for the check jobs');
const verifySite = unpackAction.runs.steps.find(step => step.name === 'Verify and unpack the built site');
const interact = job.steps.find(step => step.run?.includes('pnpm test:e2e:agent'));
const restoreSteps = job.steps.find(step => step.env?.RECORDINGS);
const keepSteps = job.steps.find(step => step.with?.name === restoreSteps.env.RECORDINGS);
const catalogE2e = ci.jobs['site-e2e'].steps.find(step => step.run?.includes('pnpm test:e2e:catalog'));

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const shell = (script, cwd, environment) => execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
  cwd, env: { ...process.env, ...environment }, stdio: 'pipe',
});

test('both full-catalog agent targets run in six shards on isolated runners and retain the existing time and worker bounds', async () => {
  assert.deepEqual(job.strategy.matrix.target, ['desktop', 'phone']);
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4, 5, 6]);
  assert.equal(job.strategy['max-parallel'], 3, 'keep one request of headroom below the model key limit of four');
  assert.equal(interact.env.AGENTIC_SHARD, `\${{ matrix.shard }}/${job.strategy.matrix.shard.length}`);
  const upload = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'catalog-agent-${{ matrix.target }}-${{ matrix.shard }}');
  assert.equal(upload.with.path, '.e2e/agent-${{ matrix.target }}-${{ matrix.shard }}/');
  assert.equal(job.strategy['fail-fast'], false);
  assert.ok(job.needs.includes('composite-site'));
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.equal(interact['timeout-minutes'], 210);
  assert.ok(job['timeout-minutes'] > interact['timeout-minutes'], 'leave time to upload the evidence of a shard that timed out');
  assert.ok(!site.steps.some(step => step.run?.includes('pnpm test:e2e:agent')), 'the serial two-target call must not remain in composite-site');
  assert.match(await readFile(new URL('../e2e.config.ts', import.meta.url), 'utf8'), /workers: 1,/);
  for (const [event, mode, expected] of [['schedule', '', true], ['workflow_dispatch', 'interactions', true], ['workflow_dispatch', 'pipeline', false], ['push', '', false], ['pull_request', '', false]]) {
    assert.equal(runInNewContext(agentReady.if, { github: { event_name: event }, inputs: { agentic_mode: mode } }), expected);
  }
  for (const ready of ['true', 'false', '']) {
    assert.equal(runInNewContext(job.if.replace('needs.composite-site', 'needs["composite-site"]'), { needs: { 'composite-site': { outputs: { agent_site_ready: ready } } } }), ready === 'true');
  }
  // Interactions test the site every check job tested: the one the build job packaged.
  assert.ok(site.steps.some(step => step.uses === './.github/actions/build-composite'));
  const packaged = builder.steps.find(step => step.with?.name === 'composite-site-${{ github.sha }}');
  const download = unpackAction.runs.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.name, packaged.with.name);
  assert.equal(packaged.with['if-no-files-found'], 'error');
  assert.ok(job.steps.some(step => step.uses === './.github/actions/composite-site'));
  assert.equal(site.outputs.agent_site_ready, '${{ steps.agent-site.outputs.ready }}');
  const processing = ci.jobs['processing-workflows'];
  assert.match(processing.if, /agentic_mode == 'pipeline'/);
  assert.match(processing.steps.find(step => step.run?.includes('pnpm test:e2e:pipeline')).run, /--target desktop --no-cache/);
  assert.ok(processing.steps.some(step => step.uses === './.github/actions/composite-site'));
});

test('the actual agent command runs each target shard without dropping cases and preserves optional app selection', async t => {
  const root = await scratch(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  const { target: targets, shard: shards } = job.strategy.matrix;
  for (const target of targets) for (const shard of shards) for (const selection of ['', 'niimath,hmc']) {
    const capture = join(root, 'args.json');
    shell(interact.run, root, { PATH: `${bin}${delimiter}${process.env.PATH}`, CAPTURE_ARGS: capture, AGENTIC_TARGET: target, AGENTIC_SHARD: `${shard}/${shards.length}`, AGENTIC_APPS: selection });
    assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), [
      'test:e2e:agent', '--skip-build', '--site-dir', 'dist', '--target', target, '--shard', `${shard}/${shards.length}`, '--output', `.e2e/agent-${target}-${shard}`,
      ...(selection ? ['--app', selection] : []),
    ]);
  }
});

test('a shard replays the newest steps its own branch or main recorded, and nothing a fork uploaded', async t => {
  const REPOSITORY = 7;
  const artifact = (id, day, { branch = 'main', from = REPOSITORY, expired = false, run = day } = {}) => ({
    id, expired, created_at: `2026-12-${day}T06:00:00Z`,
    workflow_run: { id: run, head_branch: branch, head_repository_id: from, repository_id: REPOSITORY },
  });
  // A shell function, because Git Bash on Windows would start the installed gh.
  const gh = `gh() {
  case "$2" in
    "repos/owner/webapps/actions/artifacts?name=recordings&per_page=100") cat list.json; return "$LIST_EXIT" ;;
    repos/owner/webapps/actions/artifacts/*/zip) local id=\${2%/zip}; cat "\${id##*/}.zip"; return "$DOWNLOAD_EXIT" ;;
    *) echo "unexpected request: $*" >&2; return 9 ;;
  esac
}
`;
  const restore = async (artifacts, { branch = 'main', apps = '', cancelled = false, listExit = 0, downloadExit = 0, list, zip } = {}) => {
    const root = await scratch(t);
    for (const { id } of artifacts) {
      await mkdir(join(root, `artifact-${id}`));
      const recordings = ['step.json', 'later.json'].map(name => join(root, `artifact-${id}`, name));
      for (const recording of recordings) await writeFile(recording, String(id));
      execFileSync('python3', ['-I', '-m', 'zipfile', '-c', join(root, `${id}.zip`), ...recordings]);
      if (zip) await writeFile(join(root, `${id}.zip`), zip(await readFile(join(root, `${id}.zip`))));
    }
    await writeFile(join(root, 'list.json'), list ?? JSON.stringify({ artifacts }));
    await writeFile(join(root, 'output'), '');
    const annotation = String(shell(gh + restoreSteps.run, root, {
      LIST_EXIT: listExit, DOWNLOAD_EXIT: downloadExit, GITHUB_OUTPUT: join(root, 'output'), RUNNER_TEMP: root,
      RECORDINGS: 'recordings', GITHUB_REPOSITORY: 'owner/webapps', GITHUB_REPOSITORY_ID: String(REPOSITORY), GITHUB_REF_NAME: branch,
    }));
    const steps = await readFile(join(root, '.e2e/cache/step.json'), 'utf8').catch(() => null);
    const [, keep = ''] = (await readFile(join(root, 'output'), 'utf8')).match(/^keep=(.*)$/m) ?? [];
    const uploads = runInNewContext(keepSteps.if.slice(3, -2), {
      cancelled: () => cancelled, github: { ref_name: branch }, inputs: { agentic_apps: apps }, steps: { [restoreSteps.id]: { outputs: { keep } } },
    });
    return { steps, uploads, annotation: annotation.match(/^::\w+::/)?.[0] };
  };
  const replays = id => ({ steps: id, uploads: true, annotation: undefined });
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23), artifact(3, 22)]), replays('2'), 'the newest recording wins');
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23, { from: 8 })]), replays('1'), 'a fork may name its branch main');
  assert.deepEqual(await restore([artifact(1, 21), { ...artifact(2, 23), workflow_run: { id: 23, head_branch: 'main' } }]), replays('1'), 'an artifact of an unknown repository');
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23, { branch: 'topic' })]), replays('1'), 'main ignores other branches');
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23, { branch: 'topic' })], { branch: 'topic' }), replays('2'));
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23, { branch: 'other' })], { branch: 'topic' }), replays('1'), 'a branch starts from main, not from another branch');
  assert.deepEqual(await restore([artifact(1, 22), artifact(2, 23, { run: 21 })]), replays('1'), 'a re-run of an older run recorded an older site');
  // GitHub lists the newest upload first, and jq's max_by returns the last of equals.
  assert.deepEqual(await restore([artifact(2, 22, { run: 21 }), artifact(1, 21)]), replays('2'), 'a re-run of the newest run replaces its first attempt');
  assert.deepEqual(await restore([artifact(1, 21), artifact(2, 23, { expired: true })]), replays('1'));
  assert.deepEqual(await restore([]), { steps: null, uploads: true, annotation: '::notice::' }, 'the first run records a new set');
  assert.deepEqual(await restore([artifact(1, 21)], { cancelled: true }), { ...replays('1'), uploads: false });

  // Started during a nightly, it counts as the newer run and would replace that complete set.
  assert.deepEqual(await restore([artifact(1, 21)], { apps: 'niimath' }), { ...replays('1'), uploads: false }, 'a run of some apps on main');
  assert.deepEqual(await restore([artifact(1, 21)], { apps: 'niimath', branch: 'topic' }), replays('1'), 'a run of some apps on a branch');

  // The shard still runs, but its possibly partial set must not replace the one it could not read.
  const runsLive = { steps: null, uploads: false, annotation: '::warning::' };
  for (const [failure, options] of Object.entries({
    'failed lookup': { listExit: 1 },
    'lookup that is not JSON': { list: '<html>502 Bad Gateway</html>' },
    'lookup without artifacts': { list: '{"message":"unexpected"}' },
    'empty lookup': { list: '' },
    'failed download': { downloadExit: 1 },
    'empty download': { zip: () => '' },
    'truncated download': { zip: bytes => bytes.subarray(0, bytes.length - 30) },
    // unzip writes the first file before it finds the damaged second one.
    'partly damaged download': { zip: bytes => bytes.fill(0, bytes.indexOf('later.json') + 'later.json'.length, bytes.indexOf('PK\x01\x02')) },
  })) assert.deepEqual(await restore([artifact(1, 21)], options), runsLive, failure);
});

test('a shard keeps what it recorded when a test fails or the step times out', async () => {
  const order = [restoreSteps, interact, keepSteps].map(step => job.steps.indexOf(step));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read' });
  assert.equal(restoreSteps.env.GH_TOKEN, '${{ github.token }}');
  assert.match(keepSteps.if, /!cancelled\(\)/);
  assert.equal(keepSteps.with.path, '.e2e/cache/');
  assert.equal(keepSteps.with['include-hidden-files'], true);
  assert.equal(keepSteps.with['if-no-files-found'], 'ignore', 'a shard whose first run passed no step has nothing to keep');
  assert.match(await readFile(new URL('../e2e.config.ts', import.meta.url), 'utf8'), /^ *cache: 'read-write',/m);
});

test('the workspace e2e catalog checks the apps SMOKE_APPS lists against the built site, or every app', async t => {
  const root = await scratch(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  for (const selection of ['', 'niimath,syncro']) {
    const capture = join(root, 'args.json');
    shell(catalogE2e.run, root, { PATH: `${bin}${delimiter}${process.env.PATH}`, CAPTURE_ARGS: capture, SMOKE_APPS: selection });
    assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), [
      'test:e2e:catalog', '--skip-build', '--site-dir', 'dist', '--output', '.e2e/workspace',
      ...(selection ? ['--app', selection] : []),
    ]);
  }
});

test('the runner only permits an empty shard when the unsharded selection proves it is empty', async t => {
  const root = await scratch(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pnpm'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(args));
if (args[2] === 'list') {
  fs.writeFileSync(process.env.CAPTURE_LIST, JSON.stringify(args));
  process.stdout.write(JSON.stringify({ pairs: JSON.parse(process.env.LIST_PAIRS) }));
  process.exit(Number(process.env.LIST_EXIT || 0));
}
process.exit(Number(process.env.RUN_EXIT || 0));
`, { mode: 0o755 });
  const runner = new URL('../scripts/run-agentic-tests.mjs', import.meta.url).pathname;
  const pairs = Array.from({ length: 3 }, () => ({ kind: 'test', disposition: 'run' }));
  const invoke = async (flags, environment = {}) => {
    const capture = join(root, 'args.json');
    execFileSync(process.execPath, [runner, '--mode', 'agent', '--skip-build', '--site-dir', root, '--target', 'desktop', ...flags], {
      cwd: root, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CAPTURE_ARGS: capture, CAPTURE_LIST: join(root, 'list.json'), LIST_PAIRS: JSON.stringify(pairs), NEURODESK_API_KEY: 'test-fixture-only', ...environment }, stdio: 'pipe',
    });
    return JSON.parse(await readFile(capture, 'utf8'));
  };
  assert.deepEqual(await invoke(['--shard', '2/3', '--grep', 'About', '--output', 'out']), ['exec', 'e2e', 'run', '--tag', 'help,example', '--target', 'desktop', '--grep', 'About', '--shard', '2/3', '--output', 'out']);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'list.json'), 'utf8')), ['exec', 'e2e', 'list', '--tag', 'help,example', '--target', 'desktop', '--grep', 'About', '--reporter', 'json']);
  assert.deepEqual(await invoke(['--shard', '2/3', '--output', 'out'], { LIST_PAIRS: JSON.stringify(pairs.slice(0, 1)) }), ['exec', 'e2e', 'run', '--tag', 'help,example', '--target', 'desktop', '--shard', '2/3', '--pass-with-no-tests', '--output', 'out']);
  assert.ok(!(await invoke(['--shard', '1/3'], { LIST_PAIRS: JSON.stringify(pairs.slice(0, 1)) })).includes('--pass-with-no-tests'));
  await assert.rejects(invoke(['--shard', '2/3'], { LIST_PAIRS: '[]' }), /Command failed/);
  await assert.rejects(invoke(['--shard', '2/3'], { LIST_EXIT: '2' }), /Command failed/);
  for (const code of [1, 2, 3, 4]) {
    await assert.rejects(invoke(['--shard', '2/3'], { LIST_PAIRS: JSON.stringify(pairs.slice(0, 1)), RUN_EXIT: String(code) }), /Command failed/);
  }
  for (const shard of ['0/3', '4/3', '2/0', '2', '1/9007199254740992']) {
    await assert.rejects(invoke(['--shard', shard]), /Command failed/);
  }
  assert.deepEqual(await invoke(['--output', 'out']), ['exec', 'e2e', 'run', '--tag', 'help,example', '--target', 'desktop', '--output', 'out']);
  assert.deepEqual(await invoke(['--shard', '2/3', '--list']), ['exec', 'e2e', 'list', '--tag', 'help,example', '--target', 'desktop']);
});

test('the real e2e selector partitions every catalog interaction exactly once per target', async () => {
  const cli = new URL('../node_modules/e2e/dist/cli/bin.js', import.meta.url).pathname;
  const catalog = await agenticCatalog('');
  const shardTotal = job.strategy.matrix.shard.length;
  const list = async (target, shard) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'list', '--tag', 'help,example', '--target', target, '--reporter', 'json', ...(shard ? ['--shard', `${shard}/${shardTotal}`] : [])], {
      cwd: new URL('..', import.meta.url), env: { ...process.env, E2E_APPS: '', E2E_TELEMETRY_DISABLED: '1' }, maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(stdout).pairs.filter(pair => pair.disposition === 'run');
  };
  for (const target of job.strategy.matrix.target) {
    const [whole, ...shards] = await Promise.all([list(target), ...job.strategy.matrix.shard.map(shard => list(target, shard))]);
    const key = pair => JSON.stringify([pair.target, pair.titlePath]);
    assert.equal(whole.length, catalog.reduce((count, app) => count + 1 + app.examples.length, 0));
    assert.deepEqual([...new Set(whole.map(pair => pair.titlePath[0]))].sort(), catalog.map(app => app.id).sort());
    const partition = shards.flat().map(key);
    assert.equal(new Set(partition).size, partition.length, `${target}: duplicate tests across shards`);
    assert.deepEqual(partition.sort(), whole.map(key).sort(), `${target}: shard coverage differs from the full catalog`);
    assert.ok(shards.every(shard => shard.length > 0));
  }
});

test('the transferred composite is checksum-verified before use, and missing credentials start no interactions', async t => {
  const root = await scratch(t);
  const temporary = join(root, 'temporary');
  const destination = join(root, 'destination');
  await mkdir(temporary);
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'index.html'), 'the exact tested catalog bytes');
  const output = join(root, 'outputs');
  const environment = { RUNNER_TEMP: temporary, GITHUB_WORKSPACE: destination, GITHUB_OUTPUT: output, NEURODESK_API_KEY: '' };
  shell(agentReady.run, root, environment);
  await assert.rejects(readFile(output), /ENOENT/);
  shell(agentReady.run, root, { ...environment, NEURODESK_API_KEY: 'test-fixture-only' });
  assert.equal(await readFile(output, 'utf8'), 'ready=true\n');
  shell(packageSite.run, root, environment);
  const transferred = join(temporary, 'composite-site');
  await mkdir(transferred);
  for (const name of ['composite-site.tar.zst', 'composite-site.tar.zst.sha256']) await writeFile(join(transferred, name), await readFile(join(temporary, name)));
  shell(verifySite.run, root, environment);
  assert.equal(await readFile(join(destination, 'dist', 'index.html'), 'utf8'), 'the exact tested catalog bytes');
  await rm(destination, { recursive: true });
  await writeFile(join(transferred, 'composite-site.tar.zst'), 'corrupt transfer');
  assert.throws(() => shell(verifySite.run, root, environment), /Command failed/);
  await assert.rejects(readFile(join(destination, 'dist', 'index.html')), /ENOENT/);
});
