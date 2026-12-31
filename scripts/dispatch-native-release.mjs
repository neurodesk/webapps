#!/usr/bin/env node
// Start the native builds for an app release: one per release source whose
// workflow has no active run for that tag and whose expected files are still
// missing on the published release. Reads active runs FIRST and assets SECOND
// so a build finishing between the two reads cannot trigger a double dispatch.
// Uses only Node built-ins and pure lib modules.
// Usage: node scripts/dispatch-native-release.mjs APP TAG [--ref GIT_REF] [--repo OWNER/REPO]
import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSleepBudget, ghErrorSummary, isRetryableGhError, retryGh, runGh } from './lib/github-release.mjs';
import { nativeReleases, portableSpecs, portableSpecsAt } from './lib/native-releases.mjs';
import { missingNativePlatforms } from './lib/unreleased-apps.mjs';
import { DEFAULT_RETRY_DELAYS_MS, waitForRelease } from './release-upload.mjs';

export const ACTIVE_RUN_STATUSES = Object.freeze(new Set(['queued', 'waiting', 'in_progress', 'requested', 'pending']));
// Total wait 60 s after a failed dispatch call to see whether GitHub actually queued a run.
export const DEFAULT_DISPATCH_POLL_DELAYS_MS = Object.freeze([2000, 4000, 8000, 16000, 30000]);

function isNotFoundGhError(error) {
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  return /HTTP 404\b/i.test(text) && !/repository not found/i.test(text);
}

async function readPublishedReleaseViaGh(gh, repo, tag, retryOptions = {}) {
  return retryGh(() => {
    try {
      return JSON.parse(gh(['api', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]));
    } catch (error) {
      if (isNotFoundGhError(error)) return null;
      throw error;
    }
  }, { ...retryOptions, label: `gh api releases/tags/${tag}` });
}

export async function listWorkflowRunsForTag({
  gh,
  repo,
  workflow,
  tag,
  attempts = 5,
  baseDelayMs = 2000,
  sleep = delay,
  budget = null,
  log = console.warn,
}) {
  const matching = [];
  for (let page = 1; ; page += 1) {
    const raw = await retryGh(
      () => gh([
        'api',
        `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(tag)}&per_page=100&page=${page}`,
      ]),
      { attempts, baseDelayMs, sleep, budget, log, label: `gh api workflows/${workflow}/runs (page ${page})` },
    );
    const payload = JSON.parse(raw);
    const runs = payload?.workflow_runs ?? [];
    for (const run of runs) {
      if (run?.head_branch === tag) matching.push(run);
    }
    if (runs.length < 100) break;
  }
  return matching;
}

export async function listActiveWorkflowRuns(options) {
  const runs = await listWorkflowRunsForTag(options);
  return runs.filter((run) => ACTIVE_RUN_STATUSES.has(run?.status));
}

async function waitForNewWorkflowRun({ gh, repo, workflow, tag, sinceMs, knownRunIds, retryDelays, sleep, retryOptions }) {
  const maxPollSleepMs = retryDelays.reduce((total, ms) => total + ms, 0);
  const budget = createSleepBudget(maxPollSleepMs, sleep);
  const pollReadOptions = { ...retryOptions, budget };
  for (let attempt = 0; ; attempt += 1) {
    let runs;
    try {
      runs = await listWorkflowRunsForTag({ gh, repo, workflow, tag, ...pollReadOptions });
    } catch (error) {
      if (!isRetryableGhError(error)) throw error;
      if (attempt >= retryDelays.length || budget.remaining() <= 0) return null;
      const slept = await budget.sleep(retryDelays[attempt]);
      if (!slept) return null;
      continue;
    }
    const created = runs.find((run) => {
      if (run?.id == null || knownRunIds.has(run.id)) return false;
      const ts = Date.parse(run?.created_at ?? '');
      return Number.isFinite(ts) && ts >= sinceMs;
    });
    if (created) return created;
    if (attempt >= retryDelays.length || budget.remaining() <= 0) return null;
    const slept = await budget.sleep(retryDelays[attempt]);
    if (!slept) return null;
  }
}

export async function dispatchNativeRelease({
  app,
  tag,
  sources,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  gh = runGh,
  log = console.log,
  now = Date.now,
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  dispatchPollDelays = DEFAULT_DISPATCH_POLL_DELAYS_MS,
  readAttempts = 5,
  sleep = delay,
}) {
  if (!app || !tag) throw new Error('Usage: dispatch-native-release.mjs APP TAG [--ref GIT_REF]');
  const localSources = sources.filter((source) => !source.external);
  if (!localSources.length) {
    log(`${app}: no native command line`);
    return { started: [], skippedComplete: [], skippedActive: [] };
  }
  const readRetryOptions = {
    attempts: readAttempts,
    baseDelayMs: retryDelays[0] ?? 2000,
    sleep,
    log,
  };

  const started = [];
  const skippedComplete = [];
  const skippedActive = [];
  for (const source of localSources) {
    // 1. Read existing runs FIRST so a build finishing between reads cannot trigger a second build,
    //    and retain pre-dispatch run IDs so an older completed run can never confirm a failed dispatch.
    const preDispatchRuns = await listWorkflowRunsForTag({ gh, repo, workflow: source.workflow, tag, ...readRetryOptions });
    const activeRuns = preDispatchRuns.filter((run) => ACTIVE_RUN_STATUSES.has(run?.status));
    if (activeRuns.length) {
      const first = activeRuns[0];
      log(`${app}: ${source.workflow} already has an active run (${first.status}, #${first.id ?? 'unknown'}) for ${tag}; skipping`);
      skippedActive.push(source.workflow);
      continue;
    }
    const knownRunIds = new Set(preDispatchRuns.map((run) => run?.id).filter((id) => id != null));

    // 2. Read the published release assets SECOND (retrying brief propagation lag right after publishing).
    const release = await waitForRelease({
      read: () => readPublishedReleaseViaGh(gh, repo, tag, readRetryOptions),
      check: (existing) => {
        if (!existing) {
          return { status: 'retry', message: `${app}: published release ${tag} does not exist; refusing to start native builds` };
        }
        if (existing.draft) {
          return { status: 'retry', message: `${app}: release ${tag} is still a draft; refusing to start native builds` };
        }
        return { status: 'ok', value: existing };
      },
      retryDelays,
      sleep,
    });

    const missing = missingNativePlatforms([source], release);
    if (!missing.length) {
      log(`${app}: ${source.workflow} at ${tag} already has all expected native files; skipping`);
      skippedComplete.push(source.workflow);
      continue;
    }

    // 3. Dispatch once against the exact target repo. If dispatch errors, poll for up to 60 s for a newly created run; never dispatch twice.
    const dispatchedAtMs = now();
    let dispatchError = null;
    try {
      gh(['workflow', 'run', source.workflow, '--repo', repo, '--ref', tag, '-f', `${source.publishInput}=true`]);
    } catch (error) {
      dispatchError = error;
    }
    if (dispatchError) {
      if (!isRetryableGhError(dispatchError)) {
        throw new Error(
          `${app}: failed to dispatch ${source.workflow} at ${tag} (${ghErrorSummary(dispatchError)})`,
        );
      }
      const confirmed = await waitForNewWorkflowRun({
        gh,
        repo,
        workflow: source.workflow,
        tag,
        sinceMs: dispatchedAtMs - 5000,
        knownRunIds,
        retryDelays: dispatchPollDelays,
        sleep,
        retryOptions: readRetryOptions,
      });
      if (!confirmed) {
        throw new Error(
          `${app}: failed to dispatch ${source.workflow} at ${tag} (${ghErrorSummary(dispatchError)}), `
          + 'and no new workflow run appeared within 60 s; dispatch state is unknown (not dispatching again)',
        );
      }
      log(`${app}: confirmed ${source.workflow} run #${confirmed.id ?? 'unknown'} at ${tag} after dispatch error (${ghErrorSummary(dispatchError)})`);
    } else {
      log(`${app}: started ${source.workflow} at ${tag} (missing: ${missing.join(', ')})`);
    }
    started.push(source.workflow);
  }
  return { started, skippedComplete, skippedActive };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        ref: { type: 'string' },
        repo: { type: 'string' },
      },
    });
    const [app, tag] = positionals;
    if (!app || !tag) throw new Error('Usage: dispatch-native-release.mjs APP TAG [--ref GIT_REF]');
    const specs = values.ref ? portableSpecsAt(values.ref) : await portableSpecs();
    const sources = nativeReleases(specs).get(app) ?? [];
    await dispatchNativeRelease({
      app,
      tag,
      sources,
      repo: values.repo || process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
    });
  } catch (error) {
    if (error?.stderr) process.stderr.write(String(error.stderr));
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
