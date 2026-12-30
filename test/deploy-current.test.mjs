import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ALLOWED_LISTING_PATHS,
  DEPLOYMENT_ENVIRONMENTS,
  MAX_COMPARE_FILES,
  decideLiveMonotonicity,
  decideMainCurrency,
  evaluateDeployCurrent,
  validateCompare,
  validateLatestDeploymentSha,
  validateSha,
} from '../scripts/lib/deploy-current.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SHA_P = '0'.repeat(40);
const SHA_M = 'a'.repeat(40);
const SHA_N = 'b'.repeat(40);

const modified = (filename) => ({ filename, status: 'modified', previous_filename: null });

test('main currency accepts identical commits and listing-only advances, and rejects strict-mode or non-listing advances', () => {
  assert.deepEqual(ALLOWED_LISTING_PATHS, ['registry/standalone.json', 'registry/scanner-releases.json']);
  assert.deepEqual(DEPLOYMENT_ENVIRONMENTS, ['site-publication', 'github-pages']);
  assert.equal(decideMainCurrency({ candidate: SHA_M, mainSha: SHA_M }).current, true);
  assert.equal(decideMainCurrency({ candidate: SHA_M, mainSha: SHA_M, strict: true }).current, true);

  // Strict mode (queued catalog_refresh runs in early current job) rejects any newer main commit.
  const strictStale = decideMainCurrency({ candidate: SHA_M, mainSha: SHA_N, strict: true });
  assert.equal(strictStale.current, false);
  assert.match(strictStale.reason, /strict/);

  // Ahead by automatic download listings only (either file or both).
  for (const files of [
    [modified('registry/standalone.json')],
    [modified('registry/scanner-releases.json')],
    [modified('registry/standalone.json'), modified('registry/scanner-releases.json')],
  ]) {
    const decision = decideMainCurrency({
      candidate: SHA_M,
      mainSha: SHA_N,
      mainCompare: { status: 'ahead', ahead_by: 2, behind_by: 0, files },
    });
    assert.equal(decision.current, true, JSON.stringify(files));
  }

  // Ahead by listings plus any other file is superseded.
  const withOther = decideMainCurrency({
    candidate: SHA_M,
    mainSha: SHA_N,
    mainCompare: {
      status: 'ahead',
      ahead_by: 2,
      behind_by: 0,
      files: [modified('registry/standalone.json'), modified('test/app-plan.test.mjs')],
    },
  });
  assert.equal(withOther.current, false);
  assert.match(withOther.reason, /test\/app-plan\.test\.mjs/);

  // Renames, copies, deletions, and additions touching listing paths are not listing-only updates.
  for (const file of [
    { filename: 'registry/standalone.json', status: 'renamed', previous_filename: 'registry/other.json' },
    { filename: 'registry/scanner-releases.json', status: 'renamed', previous_filename: 'registry/standalone.json' },
    { filename: 'registry/standalone.json', status: 'copied', previous_filename: 'registry/other.json' },
    { filename: 'registry/standalone.json', status: 'removed', previous_filename: null },
    { filename: 'registry/standalone.json', status: 'added', previous_filename: null },
    { filename: 'registry/standalone.json', status: 'modified', previous_filename: 'registry/other.json' },
  ]) {
    assert.equal(
      decideMainCurrency({
        candidate: SHA_M,
        mainSha: SHA_N,
        mainCompare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [file] },
      }).current,
      false,
      JSON.stringify(file),
    );
  }
});

test('other file changed and then reverted: broken commit is superseded, pre-change commit matches reverted tree', () => {
  // Candidate M introduced a change that N reverted: compare(M...N) still diffs that file,
  // so the broken commit M is superseded and will not be published.
  const brokenCandidate = decideMainCurrency({
    candidate: SHA_M,
    mainSha: SHA_N,
    mainCompare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('apps/niimath/main.js')] },
  });
  assert.equal(brokenCandidate.current, false);

  // Candidate P predated M, and N reverted M cleanly (with or without a later listing commit):
  // compare(P...N) has no net non-listing file diff. Publishing P deploys the exact reverted
  // tree (never M) and leaves P as an ancestor of main so N can still publish after it.
  for (const files of [[], [modified('registry/standalone.json')]]) {
    const preChangeCandidate = decideMainCurrency({
      candidate: SHA_P,
      mainSha: SHA_N,
      mainCompare: { status: 'ahead', ahead_by: 2, behind_by: 0, files },
    });
    assert.equal(preChangeCandidate.current, true);
  }
});

test('main currency rejects behind, diverged, and 300-file-capped comparisons', () => {
  assert.equal(
    decideMainCurrency({
      candidate: SHA_M,
      mainSha: SHA_N,
      mainCompare: { status: 'behind', ahead_by: 0, behind_by: 1, files: [] },
    }).current,
    false,
  );
  assert.equal(
    decideMainCurrency({
      candidate: SHA_M,
      mainSha: SHA_N,
      mainCompare: { status: 'diverged', ahead_by: 1, behind_by: 1, files: [] },
    }).current,
    false,
  );

  // GitHub's compare endpoint caps `files` at 300 without a truncation flag.
  const capped = Array.from({ length: MAX_COMPARE_FILES }, () => modified('registry/standalone.json'));
  const tooMany = decideMainCurrency({
    candidate: SHA_M,
    mainSha: SHA_N,
    mainCompare: { status: 'ahead', ahead_by: 5, behind_by: 0, files: capped },
  });
  assert.equal(tooMany.current, false);
  assert.match(tooMany.reason, /300-file API cap/);
});

test('live monotonicity skips behind, throws on diverged, allows reruns, and handles no prior deployment', () => {
  assert.equal(decideLiveMonotonicity({ candidate: SHA_M, liveSha: null }).current, true);
  assert.equal(decideLiveMonotonicity({ candidate: SHA_M, liveSha: SHA_M }).current, true);
  assert.equal(
    decideLiveMonotonicity({
      candidate: SHA_N,
      liveSha: SHA_M,
      liveCompare: { status: 'ahead', ahead_by: 3, behind_by: 0 },
    }).current,
    true,
  );
  const behind = decideLiveMonotonicity({
    candidate: SHA_M,
    liveSha: SHA_N,
    liveCompare: { status: 'behind', ahead_by: 0, behind_by: 2 },
  });
  assert.equal(behind.current, false);
  assert.match(behind.reason, /behind live site-publication/);

  // Divergence from the last main deployment cannot happen on a linear main branch;
  // fail visibly instead of silently skipping all future deployments.
  assert.throws(
    () => decideLiveMonotonicity({
      candidate: SHA_M,
      liveSha: SHA_N,
      liveCompare: { status: 'diverged', ahead_by: 1, behind_by: 2 },
    }),
    /diverged from live site-publication deployment/,
  );
});

test('evaluateDeployCurrent prevents partial-Worker rollbacks (P -> M -> N) and covers first-run transition', async () => {
  // Identical to main without --check-live makes zero compare or deployment calls.
  let calls = 0;
  const exact = await evaluateDeployCurrent({
    candidate: SHA_M,
    getMainSha: async () => SHA_M,
    compare: async () => { calls += 1; throw new Error('unexpected compare'); },
    getDeployments: async () => { calls += 1; throw new Error('unexpected deployments'); },
  });
  assert.equal(exact.current, true);
  assert.equal(calls, 0);

  // P -> M -> N with N partly published (Workers started under site-publication=N,
  // Pages never started so github-pages is still P): older listing-only candidate M must skip.
  const partialWorkers = await evaluateDeployCurrent({
    candidate: SHA_M,
    checkLive: true,
    getMainSha: async () => SHA_N,
    compare: async (base, head) => {
      if (base === SHA_M && head === SHA_N) {
        return { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('registry/standalone.json')] };
      }
      if (base === SHA_N && head === SHA_M) {
        return { status: 'behind', ahead_by: 0, behind_by: 1 };
      }
      throw new Error(`unexpected compare ${base}...${head}`);
    },
    getDeployments: async (env) => (env === 'site-publication' ? [{ sha: SHA_N }] : [{ sha: SHA_P }]),
  });
  assert.equal(partialWorkers.current, false);
  assert.match(partialWorkers.reason, /behind live site-publication/);

  // Re-running check-main for N after its partial Worker failure (site-publication=N, github-pages=P):
  // N equals site-publication and advances github-pages, so N is allowed to finish publishing.
  const retryPartial = await evaluateDeployCurrent({
    candidate: SHA_N,
    checkLive: true,
    getMainSha: async () => SHA_N,
    compare: async (base, head) => {
      assert.equal(base, SHA_P);
      assert.equal(head, SHA_N);
      return { status: 'ahead', ahead_by: 2, behind_by: 0 };
    },
    getDeployments: async (env) => (env === 'site-publication' ? [{ sha: SHA_N }] : [{ sha: SHA_P }]),
  });
  assert.equal(retryPartial.current, true);

  // Reverse asymmetric case: both environments have a record, site-publication is older (P)
  // while github-pages is newer (N). Candidate M must still be blocked from rolling back Pages.
  const reverseAsymmetric = await evaluateDeployCurrent({
    candidate: SHA_M,
    checkLive: true,
    getMainSha: async () => SHA_N,
    compare: async (base, head) => {
      if (base === SHA_M && head === SHA_N) {
        return { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('registry/standalone.json')] };
      }
      if (base === SHA_P && head === SHA_M) {
        return { status: 'ahead', ahead_by: 1, behind_by: 0 };
      }
      if (base === SHA_N && head === SHA_M) {
        return { status: 'behind', ahead_by: 0, behind_by: 1 };
      }
      throw new Error(`unexpected compare ${base}...${head}`);
    },
    getDeployments: async (env) => (env === 'site-publication' ? [{ sha: SHA_P }] : [{ sha: SHA_N }]),
  });
  assert.equal(reverseAsymmetric.current, false);
  assert.match(reverseAsymmetric.reason, /behind live github-pages/);

  // First-run transition: site-publication has no record yet, github-pages is at N -> older M is blocked.
  const firstRunTransition = await evaluateDeployCurrent({
    candidate: SHA_M,
    checkLive: true,
    getMainSha: async () => SHA_N,
    compare: async (base, head) => {
      if (base === SHA_M && head === SHA_N) {
        return { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('registry/standalone.json')] };
      }
      if (base === SHA_N && head === SHA_M) {
        return { status: 'behind', ahead_by: 0, behind_by: 1 };
      }
      throw new Error(`unexpected compare ${base}...${head}`);
    },
    getDeployments: async (env) => (env === 'site-publication' ? [] : [{ sha: SHA_N }]),
  });
  assert.equal(firstRunTransition.current, false);
  assert.match(firstRunTransition.reason, /behind live github-pages/);

  // No deployment yet in either environment -> allowed.
  const firstEver = await evaluateDeployCurrent({
    candidate: SHA_M,
    checkLive: true,
    getMainSha: async () => SHA_M,
    compare: async () => { throw new Error('unexpected compare'); },
    getDeployments: async () => [],
  });
  assert.equal(firstEver.current, true);
  assert.deepEqual(firstEver.liveShas, { 'site-publication': null, 'github-pages': null });

  // Steady state: both environments report SHA_P -> deduplicated to one compare call,
  // and advancing past SHA_P succeeds even without `files` in the live compare response.
  let liveCompareCalls = 0;
  const steadyAdvance = await evaluateDeployCurrent({
    candidate: SHA_N,
    checkLive: true,
    getMainSha: async () => SHA_N,
    compare: async (base, head) => {
      liveCompareCalls += 1;
      assert.equal(base, SHA_P);
      assert.equal(head, SHA_N);
      return { status: 'ahead', ahead_by: 10, behind_by: 0 };
    },
    getDeployments: async () => [{ sha: SHA_P }],
  });
  assert.equal(steadyAdvance.current, true);
  assert.equal(liveCompareCalls, 1);
});

test('validators and CLI fail closed on malformed SHAs, contradictory payloads, unknown options, and API errors', async (t) => {
  for (const bad of [null, undefined, '', 'abc123', 'A'.repeat(40), 'g'.repeat(40), 42]) {
    assert.throws(() => validateSha(bad, 'test'), /Invalid test SHA/);
  }
  for (const badCompare of [
    null,
    [],
    {},
    { status: 'unknown', ahead_by: 1, behind_by: 0, files: [] },
    { status: 'ahead', ahead_by: 0, behind_by: 0, files: [] },
    { status: 'ahead', ahead_by: 1, behind_by: 1, files: [] },
    { status: 'behind', ahead_by: 1, behind_by: 1, files: [] },
    { status: 'diverged', ahead_by: 1, behind_by: 0, files: [] },
    { status: 'identical', ahead_by: 1, behind_by: 0, files: [] },
    { status: 'ahead', ahead_by: 1, behind_by: 0, files: null },
    { status: 'ahead', ahead_by: 1, behind_by: 0, files: [null] },
    { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: '', status: 'modified' }] },
    { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'a', status: '' }] },
    { status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ filename: 'a', status: 'renamed', previous_filename: 5 }] },
  ]) {
    assert.throws(() => validateCompare(badCompare, 'x', { requireFiles: true }));
  }
  assert.throws(
    () => decideMainCurrency({ candidate: SHA_M, mainSha: SHA_N, mainCompare: { status: 'identical', ahead_by: 0, behind_by: 0, files: [] } }),
    /Inconsistent compare status/,
  );
  assert.throws(
    () => decideLiveMonotonicity({ candidate: SHA_N, liveSha: SHA_M, liveCompare: { status: 'identical', ahead_by: 0, behind_by: 0 } }),
    /Inconsistent compare status/,
  );
  for (const badDeployments of [null, {}, [null], [{}], [{ sha: 'short' }]]) {
    assert.throws(() => validateLatestDeploymentSha(badDeployments));
  }

  // CLI fails closed on invalid DEPLOY_STRICT, removed/unknown flags, malformed JSON, and API errors.
  const dir = mkdtempSync(join(tmpdir(), 'deploy-current-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stubEnv = stubCommand(dir, 'gh', `
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== 'api') process.exit(2);
    const mode = process.env.STUB_MODE;
    if (mode === 'bad-json') { console.log('{not json'); process.exit(0); }
    if (mode === 'bad-deployments') {
      if (args[1] === 'repos/neurodesk/webapps/git/ref/heads/main') {
        console.log(JSON.stringify({ object: { sha: ${JSON.stringify(SHA_M)} } }));
        process.exit(0);
      }
      console.log('null');
      process.exit(0);
    }
    process.stderr.write('HTTP 403 forbidden\\n');
    process.exit(1);
  `);
  const scriptPath = join(repoRoot, 'scripts/check-deploy-current.mjs');
  for (const [label, cliArgs, mode, extraEnv] of [
    ['bad-json', ['--check-live'], 'bad-json', {}],
    ['bad-deployments', ['--check-live'], 'bad-deployments', {}],
    ['api-error', ['--check-live'], 'api-error', {}],
    ['bad-strict', ['--check-live'], 'api-error', { DEPLOY_STRICT: 'maybe' }],
    ['unknown-flag', ['--strict'], 'api-error', {}],
  ]) {
    const output = join(dir, `fail-${label}`);
    const result = spawnSync(process.execPath, [scriptPath, ...cliArgs], {
      env: {
        ...process.env,
        ...stubEnv,
        ...extraEnv,
        STUB_MODE: mode,
        GITHUB_REPOSITORY: 'neurodesk/webapps',
        GITHUB_SHA: SHA_M,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, `${label}: expected failure, got ${result.status}`);
    assert.match(result.stderr, /^::error::/m);
    assert.throws(() => readFileSync(output, 'utf8'), { code: 'ENOENT' });
  }
});
