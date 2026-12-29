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
      const { GITHUB_SHA, GITHUB_REF_NAME, GITHUB_ACTOR, CHECKED, RESULT, EVENT, BRANCH, ACTOR } = process.env;
      const runs = 'repos/webapps/actions/workflows/catalog-validation.yml/runs?event=push&branch=' + GITHUB_REF_NAME + '&head_sha=' + process.env.EXPECTED_SHA + '&per_page=1';
      const fs = require('node:fs');
      const state = fs.existsSync('polls') ? Number(fs.readFileSync('polls')) : 0;
      const selected = state >= (process.env.TRANSIENT ? 3 : 1);
      if (args.includes(selected ? 'repos/webapps/actions/runs/123' : runs) && process.env.GH_TOKEN === 'workflow-token') {
        fs.writeFileSync('polls', String(state + 1));
        if (process.env.TRANSIENT && state === 0) process.exit(0);
        if (process.env.TRANSIENT && state === 1) {
          console.error('HTTP 502');
          process.exit(1);
        }
        const pending = (process.env.TRANSIENT && state === 2) || (process.env.SWITCH && state === 0);
        const id = process.env.SWITCH && state > 0 ? 456 : 123;
        console.log([id, CHECKED, BRANCH || GITHUB_REF_NAME, ACTOR || GITHUB_ACTOR, EVENT || 'push', pending ? 'in_progress' : 'completed', pending ? '-' : RESULT].join('\\t'));
      } else if (args.some((arg) => arg.startsWith('repos/webapps/compare/'))) {
        console.log('identical');
      } else console.log('unexpected request');
    `),
    GH_TOKEN: 'workflow-token', CATALOG_STAGE_TOKEN: 'staging-token', CREATED: 'true',
    GITHUB_SERVER_URL: root, GITHUB_REPOSITORY: 'webapps', GITHUB_ACTOR: 'neurodesk-webapps-upstream-sync[bot]',
    GITHUB_SHA: sha, EXPECTED_SHA: sha, CANDIDATE: sha, GITHUB_REF_NAME: `automation/catalog-${sha}`,
  };
  return { base, sha, git, cwd, env, remote, commit };
}

async function stage(t, overrides) {
  const { base, sha, git, cwd, env, remote } = await fixture(t);
  const script = `
    git() {
      if [[ "$1" == push ]]; then
        case "\${!#}" in
          HEAD:*) test "$GH_TOKEN" = staging-token || exit 2 ;;
          :refs/*) test "$GH_TOKEN" = workflow-token || exit 2 ;;
          *) exit 2 ;;
        esac
      fi
      command git "$@"
    }
    source "$1"
    git ls-remote --exit-code "$remote" "$ref"
  `;
  const result = spawnSync('bash', ['-c', script, 'publish', validator],
    { cwd, encoding: 'utf8', env: { ...env, CHECKED: sha, RESULT: 'success', ...overrides }, timeout: 15000 });
  assert.equal(git('ls-remote', '--heads', remote), `${base}\trefs/heads/main`);
  return { result, sha };
}

test('the optional proof uses a prepared branch and requires rejection before accepting the same checked commit', async (t) => {
  const { base, sha, git, cwd, env, remote } = await fixture(t);
  const trial = 'refs/heads/ci/verify-catalog-' + base;
  const verify = () => spawnSync('bash', ['-c', 'source "$1"', 'proof', validator], {
    cwd, encoding: 'utf8', timeout: 15000,
    env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', VERIFY_RULES: 'true',
      GITHUB_SHA: base, CHECKED: sha, RESULT: 'success' },
  });
  assert.notEqual(verify().status, 0, 'never creates a missing target');
  git('push', '--quiet', remote, base + ':' + trial);
  // Stand in for the required checks on this one ref in the local bare remote.
  await writeFile(join(remote, 'hooks/update'), `#!/bin/sh
if [ "$1" = "${trial}" ] && [ ! -f ../work/polls ]; then
  echo "2 of 2 required status checks are expected." >&2
  exit 1
fi
`, { mode: 0o755 });
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 of 2 required status checks/);
  assert.match(result.stdout, /accepted the same commit/);
  assert.deepEqual(git('ls-remote', '--heads', remote).split('\n').sort(), [`${base}\trefs/heads/main`, `${sha}\t${trial}`].sort());
});

test('only the staging push uses the App token and validation tolerates missing, unavailable and pending results', async (t) => {
  const { result, sha } = await stage(t, { TRANSIENT: 'yes' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(sha + '\trefs/heads/automation/catalog-' + sha));
  assert.match(result.stderr, /HTTP 502/);
});

test('validation fails closed on incorrect run identity, dispatch results, failures and cancellations', async (t) => {
  for (const values of [{ CHECKED: 'other' }, { ACTOR: 'other' }, { BRANCH: 'main' }, { EVENT: 'workflow_dispatch' },
    { SWITCH: 'yes' }, { RESULT: 'failure' }, { RESULT: 'cancelled' }]) {
    const { result } = await stage(t, values);
    assert.equal(result.status, 1, JSON.stringify(values));
  }
});

test('only the publisher can use catalogue checks and its candidate may change only the two registry files', async (t) => {
  const { cwd, env, commit } = await fixture(t);
  assert.deepEqual(workflow.on, { push: { branches: ['automation/catalog-*'] } });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.catalog.needs, 'scope');
  for (const [id, context] of [['scope', 'webapps-quality'], ['catalog', 'webapps-ci']]) {
    assert.ok(workflow.jobs[id].name.includes(`github.actor == 'neurodesk-webapps-upstream-sync[bot]' && github.event.created && github.ref_name == format('automation/catalog-{0}', github.sha) && '${context}' ||`));
  }
  assert.equal(workflow.jobs.scope.steps.at(-1).env.CANDIDATE, '${{ github.event.after }}');
  assert.equal(workflow.jobs.scope.steps.at(-1).env.CREATED, '${{ github.event.created }}');
  const scope = workflow.jobs.scope.steps.at(-1).run;
  const check = (values) => spawnSync('bash', ['-eo', 'pipefail', '-c', scope], { cwd, env: { ...env, ...values } }).status;
  assert.equal(check({}), 0);
  assert.notEqual(check({ GITHUB_ACTOR: 'other' }), 0);
  assert.notEqual(check({ CREATED: 'false' }), 0);
  assert.notEqual(check({ CANDIDATE: 'other' }), 0);
  assert.notEqual(check({ GITHUB_REF_NAME: 'main' }), 0);
  const sha = await commit('other.txt', 'outside the catalogue\n');
  assert.notEqual(check({ GITHUB_SHA: sha, CANDIDATE: sha, GITHUB_REF_NAME: `automation/catalog-${sha}` }), 0);
});

test('the manual publisher check runs validation without changing catalogue data, main or the live sites', async (t) => {
  const { cwd, env, git, remote, base } = await fixture(t);
  const flow = parse(await readFile(new URL('../.github/workflows/standalone-catalog.yml', import.meta.url), 'utf8'));
  const probe = flow.jobs['validate-publisher'];
  assert.deepEqual(flow.on.workflow_dispatch.inputs.verify_rules.default, false);
  assert.equal(probe.steps.at(-1).env.VERIFY_RULES, '${{ inputs.verify_rules }}');
  assert.equal(flow.jobs.publish.steps.at(-1).env.VERIFY_RULES, undefined);
  for (const job of [probe, flow.jobs.publish]) {
    assert.deepEqual(job.permissions, { contents: 'write', actions: 'read' });
    const token = job.steps.find(({ id }) => id === 'stage');
    assert.match(token.uses, /^actions\/create-github-app-token@/);
    assert.deepEqual(token.with, {
      'client-id': '${{ vars.UPSTREAM_SYNC_CLIENT_ID }}',
      'private-key': '${{ secrets.UPSTREAM_SYNC_PRIVATE_KEY }}',
      'permission-contents': 'write',
    });
    const validate = job.steps.find((step) => step.run?.includes('source scripts/validate-catalog-commit.sh'));
    assert.equal(validate.env.CATALOG_STAGE_TOKEN, '${{ steps.stage.outputs.token }}');
    assert.equal(validate.env.GH_TOKEN, '${{ github.token }}');
    assert.match(validate.run, /^export -n CATALOG_STAGE_TOKEN$/m);
  }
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
