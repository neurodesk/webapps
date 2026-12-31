import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  fetchGitHubReleases,
  isPublishedSuiteMatch,
  publishAppRelease,
  readDraftRelease,
  readExistingRelease,
  readPublishedSuite,
  resolveExistingReleaseAction,
  retryGh,
} from '../scripts/lib/github-release.mjs';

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

function ghError(stderr) {
  return Object.assign(new Error(`gh failed: ${stderr}`), { stderr });
}

test('retryGh retries transient GitHub and transport errors with backoff and stops on client errors', async () => {
  const sleeps = [];
  let calls = 0;
  const result = await retryGh(() => {
    calls += 1;
    if (calls === 1) throw ghError('HTTP 500 (https://api.github.com/repos/neurodesk/webapps/releases/504745157)');
    if (calls === 2) throw ghError('HTTP 502: Bad Gateway');
    return 'ok';
  }, { attempts: 4, baseDelayMs: 100, sleep: async (ms) => { sleeps.push(ms); }, log: () => {} });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 200]);

  let clientCalls = 0;
  await assert.rejects(
    retryGh(() => {
      clientCalls += 1;
      throw ghError('HTTP 403: Resource not accessible by integration');
    }, { attempts: 4, baseDelayMs: 100, sleep: async () => {}, log: () => {} }),
    /HTTP 403/,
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

test('publishAppRelease creates draft, uploads, and publishes, recovering cleanly from leftover drafts and mid-publish 500s', async () => {
  const noopSleep = async () => {};
  const silent = () => {};
  const baseParams = {
    tag: 'surfannotate-v0.6.20261230',
    target: 'e7c9ca576c634ff562644e51abf0184204edf34f',
    title: 'surfannotate v0.6.20261230',
    archive: 'release-bundle/surfannotate-0.6.20261230-web.zip',
    baseDelayMs: 10,
    sleep: noopSleep,
    log: silent,
  };

  // Fresh release: view(404) -> create --draft -> upload --clobber -> edit --draft=false.
  const freshCalls = [];
  const fresh = await publishAppRelease({
    ...baseParams,
    gh: (args) => {
      freshCalls.push(args.join(' '));
      if (args[1] === 'view') throw ghError('release not found');
      return '';
    },
  });
  assert.deepEqual(fresh, { tag: baseParams.tag, action: 'published' });
  assert.deepEqual(freshCalls, [
    `release view ${baseParams.tag} --json isDraft,targetCommitish,assets`,
    `release create ${baseParams.tag} --draft --target ${baseParams.target} --title ${baseParams.title} --generate-notes`,
    `release upload ${baseParams.tag} ${baseParams.archive} --clobber`,
    `release edit ${baseParams.tag} --target ${baseParams.target} --title ${baseParams.title} --draft=false`,
  ]);

  // Existing published release: only uploads asset, never creates or edits.
  const updateCalls = [];
  const updated = await publishAppRelease({
    ...baseParams,
    gh: (args) => {
      updateCalls.push(args.join(' '));
      if (args[1] === 'view') return JSON.stringify({ isDraft: false, targetCommitish: baseParams.target, assets: [] });
      return '';
    },
  });
  assert.deepEqual(updated, { tag: baseParams.tag, action: 'updated' });
  assert.deepEqual(updateCalls, [
    `release view ${baseParams.tag} --json isDraft,targetCommitish,assets`,
    `release upload ${baseParams.tag} ${baseParams.archive} --clobber`,
  ]);

  // Leftover draft release: resumes upload and publishes instead of silently leaving a draft.
  const draftCalls = [];
  const resumed = await publishAppRelease({
    ...baseParams,
    gh: (args) => {
      draftCalls.push(args.join(' '));
      if (args[1] === 'view') return JSON.stringify({ isDraft: true, targetCommitish: baseParams.target, assets: [] });
      return '';
    },
  });
  assert.deepEqual(resumed, { tag: baseParams.tag, action: 'published' });
  assert.deepEqual(draftCalls, [
    `release view ${baseParams.tag} --json isDraft,targetCommitish,assets`,
    `release upload ${baseParams.tag} ${baseParams.archive} --clobber`,
    `release edit ${baseParams.tag} --target ${baseParams.target} --title ${baseParams.title} --draft=false`,
  ]);

  // Server-side draft created before HTTP 500: re-read finds draft and avoids duplicate draft creation.
  let createdServerSide = false;
  const create500Calls = [];
  const afterCreate500 = await publishAppRelease({
    ...baseParams,
    gh: (args) => {
      create500Calls.push(args[1]);
      if (args[1] === 'view') {
        if (!createdServerSide) throw ghError('release not found');
        return JSON.stringify({ isDraft: true, targetCommitish: baseParams.target, assets: [] });
      }
      if (args[1] === 'create') {
        createdServerSide = true;
        throw ghError('HTTP 500 (https://api.github.com/repos/neurodesk/webapps/releases)');
      }
      return '';
    },
  });
  assert.deepEqual(afterCreate500, { tag: baseParams.tag, action: 'published' });
  assert.deepEqual(create500Calls, ['view', 'create', 'view', 'upload', 'edit']);

  // Mid-publish HTTP 500 on edit: retries when still draft, and completes immediately if server already published.
  let editAttempts = 0;
  const editRetryCalls = [];
  await publishAppRelease({
    ...baseParams,
    gh: (args) => {
      editRetryCalls.push(args[1]);
      if (args[1] === 'view') {
        return JSON.stringify({ isDraft: editAttempts < 2, targetCommitish: baseParams.target, assets: [] });
      }
      if (args[1] === 'edit') {
        editAttempts += 1;
        throw ghError('HTTP 500 (https://api.github.com/repos/neurodesk/webapps/releases/504745157)');
      }
      return '';
    },
  });
  assert.deepEqual(editRetryCalls, ['view', 'upload', 'edit', 'view', 'edit', 'view']);

  // Non-retryable auth error on lookup must fail immediately without attempting creation.
  const authCalls = [];
  await assert.rejects(
    publishAppRelease({
      ...baseParams,
      gh: (args) => {
        authCalls.push(args[1]);
        throw ghError('HTTP 401: Bad credentials');
      },
    }),
    /HTTP 401/,
  );
  assert.deepEqual(authCalls, ['view']);
});

test('fetchGitHubReleases paginates and retries transient 5xx and transport failures per page', async () => {
  const calls = [];
  let page1Fails = 0;
  const page1Items = Array.from({ length: 100 }, (_, i) => ({ tag_name: `app-v0.1.${i}` }));
  const page2Items = [{ tag_name: 'app-v0.2.0' }];
  const releases = await fetchGitHubReleases({
    attempts: 4,
    baseDelayMs: 10,
    sleep: async () => {},
    log: () => {},
    fetchImpl: async (url) => {
      calls.push(url);
      if (new URL(url).searchParams.get('page') === '1') {
        page1Fails += 1;
        if (page1Fails === 1) return { ok: false, status: 502 };
        if (page1Fails === 2) throw new TypeError('fetch failed');
        return { ok: true, status: 200, json: async () => page1Items };
      }
      return { ok: true, status: 200, json: async () => page2Items };
    },
  });
  assert.equal(releases.length, 101);
  assert.equal(calls.length, 4);

  let forbiddenCalls = 0;
  await assert.rejects(
    fetchGitHubReleases({
      attempts: 3,
      baseDelayMs: 10,
      sleep: async () => {},
      log: () => {},
      fetchImpl: async () => {
        forbiddenCalls += 1;
        return { ok: false, status: 403 };
      },
    }),
    /HTTP 403/,
  );
  assert.equal(forbiddenCalls, 1);
});
