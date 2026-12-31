import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createSleepBudget, isPublishedSuiteMatch, isRetryableGhError, isRetryableHttpStatus, readDraftRelease, readExistingRelease, readPublishedSuite, resolveExistingReleaseAction, retryGh } from '../scripts/lib/github-release.mjs';

test('only a missing GitHub release permits creation; failures remain actionable', () => {
  const missing = Object.assign(new Error('gh failed'), { stderr: 'release not found' });
  assert.equal(readDraftRelease(() => { throw missing; }, 'tag'), null);
  assert.equal(readExistingRelease(() => { throw missing; }, 'tag'), null);
  for (const stderr of ['HTTP 401: Bad credentials', 'HTTP 403: Forbidden', 'HTTP 404: repository not found', 'connection refused']) {
    const error = Object.assign(new Error('gh failed'), { stderr });
    assert.throws(() => readDraftRelease(() => { throw error; }, 'tag'), actual => actual === error);
    assert.throws(() => readExistingRelease(() => { throw error; }, 'tag'), actual => actual === error);
  }
  assert.throws(() => readDraftRelease(() => 'invalid json', 'tag'), SyntaxError);
  assert.deepEqual(readDraftRelease(() => '{"isDraft":true}', 'tag'), { isDraft: true });
});

test('published suite idempotency accepts only the exact published version and revision', async () => {
  const published = {
    isDraft: false,
    targetCommitish: 'abc123',
    assets: [{ name: 'standalone-catalog.json', url: 'https://example.invalid/catalog.json' }],
  };
  const catalogJson = { suites: { neuro: { version: '0.49.20261216', revision: 'abc123' } } };
  assert.equal(
    await isPublishedSuiteMatch(published, { catalogId: 'neuro', version: '0.49.20261216', revision: 'abc123', fetchJson: async () => catalogJson }),
    true,
  );
  assert.equal(
    await isPublishedSuiteMatch(published, { catalogId: 'neuro', version: '0.49.20261216', revision: 'def456', fetchJson: async () => catalogJson }),
    false,
  );
  assert.equal(
    await isPublishedSuiteMatch({ ...published, isDraft: true }, { catalogId: 'neuro', version: '0.49.20261216', revision: 'abc123', fetchJson: async () => catalogJson }),
    false,
  );
  assert.equal(
    await isPublishedSuiteMatch({ ...published, assets: [] }, { catalogId: 'neuro', version: '0.49.20261216', revision: 'abc123', fetchJson: async () => catalogJson }),
    false,
  );
  assert.deepEqual(
    await readPublishedSuite(published, { catalogId: 'neuro', version: '0.49.20261216', fetchJson: async () => catalogJson }),
    { version: '0.49.20261216', revision: 'abc123' },
  );
  assert.equal(
    await readPublishedSuite(published, { catalogId: 'neuro', version: '0.49.20261217', fetchJson: async () => catalogJson }),
    null,
  );
});

test('existing release resolution keeps same-day published suites only when keepExisting is set and catalog matches', async () => {
  const published = {
    isDraft: false,
    targetCommitish: 'abc123',
    assets: [{ name: 'standalone-catalog.json', url: 'https://example.invalid/catalog.json' }],
  };
  const catalogJson = { suites: { omop: { version: '0.49.20261221', revision: 'abc123' } } };
  const fetchJson = async () => catalogJson;

  assert.deepEqual(
    await resolveExistingReleaseAction(null, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: true, fetchJson }),
    { action: 'publish' },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction({ ...published, isDraft: true }, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: true, fetchJson }),
    { action: 'publish' },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction(published, { catalogId: 'omop', version: '0.49.20261221', revision: 'abc123', keepExisting: false, fetchJson }),
    { action: 'keep', reason: 'same-revision', publishedRevision: 'abc123' },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction(published, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: false, fetchJson }),
    { action: 'reject', publishedRevision: 'abc123' },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction(published, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: true, fetchJson }),
    { action: 'keep', reason: 'same-day', publishedRevision: 'abc123' },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction({ ...published, assets: [] }, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: true, fetchJson }),
    { action: 'reject', publishedRevision: null },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction(published, { catalogId: 'omop', version: '0.49.20261222', revision: 'def456', keepExisting: true, fetchJson }),
    { action: 'reject', publishedRevision: null },
  );
  assert.deepEqual(
    await resolveExistingReleaseAction(published, { catalogId: 'omop', version: '0.49.20261221', revision: 'def456', keepExisting: true, fetchJson: async () => { throw new Error('HTTP 500'); } }),
    { action: 'reject', publishedRevision: null },
  );
});


test('default execFileSync options preserve release stderr and child exit status', () => {
  const gh = () => execFileSync(process.execPath, ['-e', 'process.stderr.write("release not found"); process.exit(1);'], { encoding: 'utf8' }).trim();
  assert.equal(readDraftRelease(gh, 'new-tag'), null);
  assert.throws(() => execFileSync(process.execPath, ['-e', 'process.exit(1);'], { encoding: 'utf8' }), error => error.status === 1);
});

test('retryGh retries transient GitHub and transport errors with backoff and stops on client errors', async () => {
  const ghError = (stderr) => Object.assign(new Error(`gh failed: ${stderr}`), { stderr });
  assert.equal(isRetryableHttpStatus(500), true);
  assert.equal(isRetryableHttpStatus(502), true);
  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(408), true);
  assert.equal(isRetryableHttpStatus(403), false);
  assert.equal(isRetryableHttpStatus(404), false);

  // Explicit HTTP status codes take precedence over transport-like wording in 4xx errors.
  assert.equal(isRetryableGhError(ghError('Request Time-out (HTTP 408)')), true);
  assert.equal(isRetryableGhError(ghError('HTTP 429: Too Many Requests')), true);
  assert.equal(isRetryableGhError(ghError('HTTP 403: API rate limit exceeded')), true);
  assert.equal(isRetryableGhError(ghError('HTTP 403: Resource not accessible by integration')), false);
  assert.equal(isRetryableGhError(ghError('HTTP 422: Validation Failed (invalid timeout value)')), false);
  assert.equal(isRetryableGhError(ghError('Post "https://api.github.com": TLS handshake timeout')), true);

  // Sleep budget caps total sleep time across nested retries.
  const budgetSleeps = [];
  const budget = createSleepBudget(150, async (ms) => { budgetSleeps.push(ms); });
  assert.equal(await budget.sleep(100), true);
  assert.equal(await budget.sleep(100), true);
  assert.equal(await budget.sleep(100), false);
  assert.deepEqual(budgetSleeps, [100, 50]);
  assert.equal(budget.remaining(), 0);

  const sleeps = [];
  let calls = 0;
  const result = await retryGh(() => {
    calls += 1;
    if (calls === 1) throw ghError('HTTP 500 (https://api.github.com/repos/neurodesk/webapps/releases/504745157)');
    if (calls === 2) throw ghError('Request Time-out (HTTP 408)');
    return 'ok';
  }, { attempts: 4, baseDelayMs: 100, sleep: async (ms) => { sleeps.push(ms); }, log: () => {} });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 200]);

  let clientCalls = 0;
  await assert.rejects(
    retryGh(() => {
      clientCalls += 1;
      throw ghError('HTTP 422: Validation Failed (invalid timeout value)');
    }, { attempts: 4, baseDelayMs: 100, sleep: async () => {}, log: () => {} }),
    /HTTP 422/,
  );
  assert.equal(clientCalls, 1);

  let exhaustedCalls = 0;
  await assert.rejects(
    retryGh(() => {
      exhaustedCalls += 1;
      throw ghError('HTTP 503: Service Unavailable');
    }, { attempts: 3, baseDelayMs: 50, sleep: async () => {}, log: () => {} }),
    /HTTP 503/,
  );
  assert.equal(exhaustedCalls, 3);
});
