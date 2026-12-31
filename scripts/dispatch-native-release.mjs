#!/usr/bin/env node
// Start the native builds for an app release: one per release source whose
// workflow has no active run for that tag and whose expected files are still
// missing on the published release. Reads active runs FIRST and assets SECOND
// so a build finishing between the two reads cannot trigger a double dispatch.
// Uses only Node built-ins and pure lib modules.
// Usage: node scripts/dispatch-native-release.mjs APP TAG [--ref GIT_REF] [--repo OWNER/REPO]
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { nativeReleases, portableSpecs, portableSpecsAt } from './lib/native-releases.mjs';
import { missingNativePlatforms } from './lib/unreleased-apps.mjs';
import { DEFAULT_RETRY_DELAYS_MS, waitForRelease } from './release-upload.mjs';

export const ACTIVE_RUN_STATUSES = Object.freeze(new Set(['queued', 'waiting', 'in_progress', 'requested', 'pending']));
// Total wait 60 s after a failed dispatch call to see whether GitHub actually queued a run.
export const DEFAULT_DISPATCH_POLL_DELAYS_MS = Object.freeze([2000, 4000, 8000, 16000, 30000]);

function defaultGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function firstErrorLine(error) {
  return String(error?.stderr || error?.message || error).trim().split(/\r?\n/)[0];
}

function isNotFoundGhError(error) {
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  return /HTTP 404\b/i.test(text) && !/repository not found/i.test(text);
}

function readPublishedReleaseViaGh(gh, repo, tag) {
  try {
    return JSON.parse(gh(['api', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]));
  } catch (error) {
    if (isNotFoundGhError(error)) return null;
    throw error;
  }
}

export function listWorkflowRunsForTag({ gh, repo, workflow, tag }) {
  const matching = [];
  for (let page = 1; ; page += 1) {
    const raw = gh([
      'api',
      `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(tag)}&per_page=100&page=${page}`,
    ]);
    const payload = JSON.parse(raw);
    const runs = payload?.workflow_runs ?? [];
    for (const run of runs) {
      if (run?.head_branch === tag) matching.push(run);
    }
    if (runs.length < 100) break;
  }
  return matching;
}

export function listActiveWorkflowRuns({ gh, repo, workflow, tag }) {
  return listWorkflowRunsForTag({ gh, repo, workflow, tag })
    .filter((run) => ACTIVE_RUN_STATUSES.has(run?.status));
}

async function waitForNewWorkflowRun({ gh, repo, workflow, tag, sinceMs, retryDelays, sleep }) {
  for (let attempt = 0; ; attempt += 1) {
    const runs = listWorkflowRunsForTag({ gh, repo, workflow, tag });
    const created = runs.find((run) => {
      const ts = Date.parse(run?.created_at ?? '');
      return Number.isFinite(ts) && ts >= sinceMs;
    });
    if (created) return created;
    if (attempt >= retryDelays.length) return null;
    await sleep(retryDelays[attempt]);
  }
}

export async function dispatchNativeRelease({
  app,
  tag,
  sources,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  gh = defaultGh,
  log = console.log,
  now = Date.now,
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  dispatchPollDelays = DEFAULT_DISPATCH_POLL_DELAYS_MS,
  sleep = delay,
}) {
  if (!app || !tag) throw new Error('Usage: dispatch-native-release.mjs APP TAG [--ref GIT_REF]');
  const localSources = sources.filter((source) => !source.external);
  if (!localSources.length) {
    log(`${app}: no native command line`);
    return { started: [], skippedComplete: [], skippedActive: [] };
  }

  const started = [];
  const skippedComplete = [];
  const skippedActive = [];
  for (const source of localSources) {
    // 1. Read active runs FIRST so a build finishing between reads cannot trigger a second build.
    const activeRuns = listActiveWorkflowRuns({ gh, repo, workflow: source.workflow, tag });
    if (activeRuns.length) {
      const first = activeRuns[0];
      log(`${app}: ${source.workflow} already has an active run (${first.status}, #${first.id ?? 'unknown'}) for ${tag}; skipping`);
      skippedActive.push(source.workflow);
      continue;
    }

    // 2. Read the published release assets SECOND (retrying brief propagation lag right after publishing).
    const release = await waitForRelease({
      read: () => readPublishedReleaseViaGh(gh, repo, tag),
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

    // 3. Dispatch once. If dispatch errors, poll for up to 60 s for a newly created run; never dispatch twice.
    const dispatchedAtMs = now();
    let dispatchError = null;
    try {
      gh(['workflow', 'run', source.workflow, '--ref', tag, '-f', `${source.publishInput}=true`]);
    } catch (error) {
      dispatchError = error;
    }
    if (dispatchError) {
      const confirmed = await waitForNewWorkflowRun({
        gh,
        repo,
        workflow: source.workflow,
        tag,
        sinceMs: dispatchedAtMs - 5000,
        retryDelays: dispatchPollDelays,
        sleep,
      });
      if (!confirmed) {
        throw new Error(
          `${app}: failed to dispatch ${source.workflow} at ${tag} (${firstErrorLine(dispatchError)}), `
          + 'and no new workflow run appeared within 60 s; dispatch state is unknown (not dispatching again)',
        );
      }
      log(`${app}: confirmed ${source.workflow} run #${confirmed.id ?? 'unknown'} at ${tag} after dispatch error (${firstErrorLine(dispatchError)})`);
    } else {
      log(`${app}: started ${source.workflow} at ${tag} (missing: ${missing.join(', ')})`);
    }
    started.push(source.workflow);
  }
  return { started, skippedComplete, skippedActive };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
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
}
