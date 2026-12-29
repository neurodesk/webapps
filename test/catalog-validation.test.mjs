import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { stubCommand } from '../test-utils/stub-command.mjs';

const workflow = parse(await readFile(new URL('../.github/workflows/catalog-validation.yml', import.meta.url), 'utf8'));
const validator = fileURLToPath(new URL('../scripts/validate-catalog-commit.sh', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  const remote = join(root, 'webapps.git');
  await mkdir(join(cwd, 'registry'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  git('init', '--bare', '--quiet', '-b', 'main', remote);
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Fixture');
  const commit = async (file, data) => {
    await writeFile(join(cwd, file), data);
    git('add', '--', file);
    git('commit', '--quiet', '-m', 'catalog test');
    return git('rev-parse', 'HEAD');
  };
  const base = await commit('registry/standalone.json', '{}\n');
  git('push', '--quiet', remote, 'HEAD:main');
  const sha = await commit('registry/standalone.json', '{"downloads":[]}\n');
  stubCommand(root, 'sleep', '');
  const env = {
    ...process.env,
    ...stubCommand(root, 'gh', `
      const args = process.argv.slice(2);
      if (args.includes('repos/webapps/git/ref/heads/' + process.env.GITHUB_REF_NAME)) {
        console.log(process.env.GITHUB_SHA);
      } else if (args.includes('repos/webapps/actions/workflows/catalog-validation.yml/dispatches')) {
        const expected = 'automation/catalog-' + process.env.GITHUB_SHA;
        if (!args.includes('ref=' + expected) || !args.includes('inputs[candidate]=' + process.env.GITHUB_SHA)) process.exit(2);
        if (process.env.TRANSIENT) require('node:fs').writeFileSync('dispatched', 'once', { flag: 'wx' });
        console.log(123);
      } else if (args.includes('repos/webapps/actions/runs/123')) {
        if (process.env.TRANSIENT && !require('node:fs').existsSync('retried')) {
          require('node:fs').writeFileSync('retried', 'yes');
          console.error('HTTP 502');
          process.exit(1);
        }
        console.log(process.env.CHECKED + '\\tcompleted\\t' + process.env.RESULT);
      } else if (args.some((arg) => arg.startsWith('repos/webapps/compare/'))) {
        console.log('identical');
      } else process.exit(1);
    `),
    GITHUB_SERVER_URL: root, GITHUB_REPOSITORY: 'webapps', GITHUB_ACTOR: 'github-actions[bot]',
    GITHUB_SHA: sha, CANDIDATE: sha, GITHUB_REF_NAME: `automation/catalog-${sha}`,
  };
  return { base, sha, git, cwd, env, remote, commit };
}

test('staging requires success on the exact candidate and cleans up its own ref without changing main', async (t) => {
  const { base, sha, git, cwd, env, remote } = await fixture(t);
  for (const [CHECKED, RESULT, expected] of [[sha, 'success', 0], [base, 'success', 1], [sha, 'failure', 1], [sha, 'cancelled', 1]]) {
    const result = spawnSync('bash', ['-c', 'source "$1"\ngit ls-remote --exit-code "$remote" "$ref"', 'publish', validator],
      { cwd, encoding: 'utf8', env: { ...env, CHECKED, RESULT, TRANSIENT: expected === 0 ? 'yes' : '' }, timeout: 15000 });
    assert.equal(result.status, expected, result.stderr);
    if (expected === 0) {
      assert.ok(result.stdout.includes(sha + '\trefs/heads/automation/catalog-' + sha));
      assert.match(result.stderr, /HTTP 502/);
    }
    assert.equal(git('ls-remote', '--heads', remote), `${base}\trefs/heads/main`);
  }
});

test('only the publisher can use catalogue checks and its candidate may change only the two registry files', async (t) => {
  const { cwd, env, commit } = await fixture(t);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.catalog.needs, 'scope');
  for (const [id, context] of [['scope', 'webapps-quality'], ['catalog', 'webapps-ci']]) {
    assert.ok(workflow.jobs[id].name.includes(`github.actor == 'github-actions[bot]' && startsWith(github.ref, 'refs/heads/automation/catalog-') && '${context}' ||`));
  }
  const scope = workflow.jobs.scope.steps.at(-1).run;
  const check = (values) => spawnSync('bash', ['-eo', 'pipefail', '-c', scope], { cwd, env: { ...env, ...values } }).status;
  assert.equal(check({}), 0);
  assert.notEqual(check({ GITHUB_ACTOR: 'other' }), 0);
  assert.notEqual(check({ CANDIDATE: 'other' }), 0);
  assert.notEqual(check({ GITHUB_REF_NAME: 'main' }), 0);
  const sha = await commit('other.txt', 'outside the catalogue\n');
  assert.notEqual(check({ GITHUB_SHA: sha, CANDIDATE: sha, GITHUB_REF_NAME: `automation/catalog-${sha}` }), 0);
});

test('the manual publisher check runs validation without changing catalogue data, main or the live sites', async (t) => {
  const { cwd, env, git, remote, base } = await fixture(t);
  const flow = parse(await readFile(new URL('../.github/workflows/standalone-catalog.yml', import.meta.url), 'utf8'));
  const probe = flow.jobs['validate-publisher'];
  assert.equal(probe.if, "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.releases == 'check-only'");
  assert.equal(flow.jobs.compute.if, "github.event_name != 'workflow_dispatch' || inputs.releases != 'check-only'");
  assert.equal(flow.jobs.publish.needs, 'compute');
  assert.equal(flow.jobs.refresh.needs, 'publish');
  const file = 'registry/standalone.json';
  await writeFile(join(cwd, file), '{\n  "downloads": []\n}\n');
  const step = probe.steps.at(-1).run;
  assert.ok(step.trim().endsWith('source scripts/validate-catalog-commit.sh'));
  execFileSync('bash', ['-e', '-c', step.slice(0, step.indexOf('source scripts/'))], { cwd, env });
  assert.deepEqual(JSON.parse(git('show', 'HEAD:' + file)), { downloads: [] });
  assert.equal(git('diff', '--check', 'HEAD^', 'HEAD'), '');
  assert.equal(git('ls-remote', '--heads', remote), `${base}\trefs/heads/main`);
});
