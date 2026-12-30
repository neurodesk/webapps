import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ALLOWED_LISTING_PATHS,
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

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

const modified = (filename) => ({ filename, status: 'modified', previous_filename: null });

test('main currency accepts identical commits and listing-only advances, and rejects strict-mode or non-listing advances', () => {
  assert.deepEqual(ALLOWED_LISTING_PATHS, ['registry/standalone.json', 'registry/scanner-releases.json']);
  assert.equal(decideMainCurrency({ candidate: SHA_A, mainSha: SHA_A }).current, true);
  assert.equal(decideMainCurrency({ candidate: SHA_A, mainSha: SHA_A, strict: true }).current, true);

  // Strict mode (queued catalog_refresh runs in early current job) rejects any newer main commit.
  const strictStale = decideMainCurrency({ candidate: SHA_A, mainSha: SHA_B, strict: true });
  assert.equal(strictStale.current, false);
  assert.match(strictStale.reason, /strict/);

  // Ahead by automatic download listings only (either file or both).
  for (const files of [
    [modified('registry/standalone.json')],
    [modified('registry/scanner-releases.json')],
    [modified('registry/standalone.json'), modified('registry/scanner-releases.json')],
  ]) {
    const decision = decideMainCurrency({
      candidate: SHA_A,
      mainSha: SHA_B,
      mainCompare: { status: 'ahead', ahead_by: 2, behind_by: 0, files },
    });
    assert.equal(decision.current, true, JSON.stringify(files));
  }

  // Ahead by listings plus any other file is superseded.
  const withOther = decideMainCurrency({
    candidate: SHA_A,
    mainSha: SHA_B,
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
        candidate: SHA_A,
        mainSha: SHA_B,
        mainCompare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [file] },
      }).current,
      false,
      JSON.stringify(file),
    );
  }
});

test('other file changed and then reverted: broken commit is superseded, pre-change commit matches reverted tree', () => {
  // Candidate B introduced a change that C reverted: compare(B...C) still diffs that file,
  // so the broken commit B is superseded and will not be published.
  const brokenCandidate = decideMainCurrency({
    candidate: SHA_B,
    mainSha: SHA_C,
    mainCompare: { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('apps/niimath/main.js')] },
  });
  assert.equal(brokenCandidate.current, false);

  // Candidate A predated B, and C reverted B cleanly (with or without a later listing commit):
  // compare(A...C) has no net non-listing file diff. Publishing A deploys the exact reverted
  // tree (never B) and leaves A as an ancestor of main so C/D can still publish after it.
  for (const files of [[], [modified('registry/standalone.json')]]) {
    const preChangeCandidate = decideMainCurrency({
      candidate: SHA_A,
      mainSha: SHA_C,
      mainCompare: { status: 'ahead', ahead_by: 2, behind_by: 0, files },
    });
    assert.equal(preChangeCandidate.current, true);
  }
});

test('main currency rejects behind, diverged, and 300-file-capped comparisons', () => {
  assert.equal(
    decideMainCurrency({
      candidate: SHA_A,
      mainSha: SHA_B,
      mainCompare: { status: 'behind', ahead_by: 0, behind_by: 1, files: [] },
    }).current,
    false,
  );
  assert.equal(
    decideMainCurrency({
      candidate: SHA_A,
      mainSha: SHA_B,
      mainCompare: { status: 'diverged', ahead_by: 1, behind_by: 1, files: [] },
    }).current,
    false,
  );

  // GitHub's compare endpoint caps `files` at 300 without a truncation flag.
  const capped = Array.from({ length: MAX_COMPARE_FILES }, () => modified('registry/standalone.json'));
  const tooMany = decideMainCurrency({
    candidate: SHA_A,
    mainSha: SHA_B,
    mainCompare: { status: 'ahead', ahead_by: 5, behind_by: 0, files: capped },
  });
  assert.equal(tooMany.current, false);
  assert.match(tooMany.reason, /300-file API cap/);
});

test('live monotonicity prevents rollbacks, allows reruns of the live commit, and handles no prior deployment', () => {
  assert.equal(decideLiveMonotonicity({ candidate: SHA_A, liveSha: null }).current, true);
  assert.equal(decideLiveMonotonicity({ candidate: SHA_A, liveSha: SHA_A }).current, true);
  assert.equal(
    decideLiveMonotonicity({
      candidate: SHA_B,
      liveSha: SHA_A,
      liveCompare: { status: 'ahead', ahead_by: 3, behind_by: 0 },
    }).current,
    true,
  );
  assert.equal(
    decideLiveMonotonicity({
      candidate: SHA_A,
      liveSha: SHA_B,
      liveCompare: { status: 'behind', ahead_by: 0, behind_by: 2 },
    }).current,
    false,
  );
  assert.equal(
    decideLiveMonotonicity({
      candidate: SHA_A,
      liveSha: SHA_B,
      liveCompare: { status: 'diverged', ahead_by: 1, behind_by: 2 },
    }).current,
    false,
  );
});

test('evaluateDeployCurrent skips unnecessary API calls and enforces live monotonicity across parallel builds', async () => {
  // Identical to main without --check-live makes zero compare or deployment calls.
  let calls = 0;
  const exact = await evaluateDeployCurrent({
    candidate: SHA_A,
    getMainSha: async () => SHA_A,
    compare: async () => { calls += 1; throw new Error('unexpected compare'); },
    getDeployments: async () => { calls += 1; throw new Error('unexpected deployments'); },
  });
  assert.equal(exact.current, true);
  assert.equal(calls, 0);

  // Main ahead by listings only, and a newer deployment (even one whose status was `failure`)
  // is already live at SHA_B -> candidate SHA_A must not move the site backwards.
  const backward = await evaluateDeployCurrent({
    candidate: SHA_A,
    checkLive: true,
    getMainSha: async () => SHA_B,
    compare: async (base, head, { requireFiles }) => {
      if (base === SHA_A && head === SHA_B) {
        assert.equal(requireFiles, true);
        return { status: 'ahead', ahead_by: 2, behind_by: 0, files: [modified('registry/standalone.json')] };
      }
      if (base === SHA_B && head === SHA_A) {
        assert.equal(requireFiles, false);
        return { status: 'behind', ahead_by: 0, behind_by: 2 };
      }
      throw new Error(`unexpected compare ${base}...${head}`);
    },
    getDeployments: async () => [{ sha: SHA_B, state: 'failure' }],
  });
  assert.equal(backward.current, false);
  assert.match(backward.reason, /behind relative to live deployment/);

  // Re-run of the live commit SHA_A while main only gained a listing SHA_B -> allowed.
  const rerunLive = await evaluateDeployCurrent({
    candidate: SHA_A,
    checkLive: true,
    getMainSha: async () => SHA_B,
    compare: async (base, head) => {
      assert.equal(base, SHA_A);
      assert.equal(head, SHA_B);
      return { status: 'ahead', ahead_by: 1, behind_by: 0, files: [modified('registry/standalone.json')] };
    },
    getDeployments: async () => [{ sha: SHA_A }],
  });
  assert.equal(rerunLive.current, true);

  // No prior github-pages deployment yet -> allowed.
  const firstEver = await evaluateDeployCurrent({
    candidate: SHA_A,
    checkLive: true,
    getMainSha: async () => SHA_A,
    compare: async () => { throw new Error('unexpected compare'); },
    getDeployments: async () => [],
  });
  assert.equal(firstEver.current, true);
  assert.equal(firstEver.liveSha, null);

  // Advancing from live commit succeeds even when >300 files changed since the live commit
  // (only `candidate...main` inspects `files`).
  const largeAdvance = await evaluateDeployCurrent({
    candidate: SHA_B,
    checkLive: true,
    getMainSha: async () => SHA_B,
    compare: async (base, head, { requireFiles }) => {
      assert.equal(base, SHA_A);
      assert.equal(head, SHA_B);
      assert.equal(requireFiles, false);
      return { status: 'ahead', ahead_by: 10, behind_by: 0 };
    },
    getDeployments: async () => [{ sha: SHA_A }],
  });
  assert.equal(largeAdvance.current, true);
});

test('validators and CLI fail closed on malformed SHAs, contradictory API payloads, and API errors', async (t) => {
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
    () => decideMainCurrency({ candidate: SHA_A, mainSha: SHA_B, mainCompare: { status: 'identical', ahead_by: 0, behind_by: 0, files: [] } }),
    /Inconsistent compare status/,
  );
  assert.throws(
    () => decideLiveMonotonicity({ candidate: SHA_B, liveSha: SHA_A, liveCompare: { status: 'identical', ahead_by: 0, behind_by: 0 } }),
    /Inconsistent compare status/,
  );
  for (const badDeployments of [null, {}, [null], [{}], [{ sha: 'short' }]]) {
    assert.throws(() => validateLatestDeploymentSha(badDeployments));
  }

  // CLI fails closed on invalid DEPLOY_STRICT, malformed JSON, and non-zero gh exit.
  const dir = mkdtempSync(join(tmpdir(), 'deploy-current-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stubEnv = stubCommand(dir, 'gh', `
    const mode = process.env.STUB_MODE;
    if (mode === 'bad-json') { console.log('{not json'); process.exit(0); }
    if (mode === 'bad-deployments') {
      if (process.argv[3].includes('/git/ref/')) { console.log(JSON.stringify({ object: { sha: ${JSON.stringify(SHA_A)} } })); process.exit(0); }
      console.log('null');
      process.exit(0);
    }
    process.stderr.write('HTTP 403 forbidden\\n');
    process.exit(1);
  `);
  const scriptPath = join(repoRoot, 'scripts/check-deploy-current.mjs');
  for (const [mode, extraEnv] of [
    ['bad-json', {}],
    ['bad-deployments', {}],
    ['api-error', {}],
    ['api-error', { DEPLOY_STRICT: 'maybe' }],
  ]) {
    const output = join(dir, `fail-${mode}-${extraEnv.DEPLOY_STRICT || 'none'}`);
    const result = spawnSync(process.execPath, [scriptPath, '--check-live'], {
      env: {
        ...process.env,
        ...stubEnv,
        ...extraEnv,
        STUB_MODE: mode,
        GITHUB_REPOSITORY: 'neurodesk/webapps',
        GITHUB_SHA: SHA_A,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, `${mode}: expected failure, got ${result.status}`);
    assert.match(result.stderr, /^::error::/m);
    assert.throws(() => readFileSync(output, 'utf8'), { code: 'ENOENT' });
  }
});
