#!/usr/bin/env node
// Start the native builds for an app release: one per release source whose
// expected files are still missing and whose workflow has no active run for
// that tag. Uses only Node built-ins and pure lib modules.
// Usage: node scripts/dispatch-native-release.mjs APP TAG [--ref GIT_REF] [--repo OWNER/REPO]
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readExistingRelease } from './lib/github-release.mjs';
import { nativeReleases, portableSpecs, portableSpecsAt } from './lib/native-releases.mjs';
import { missingNativePlatforms } from './lib/unreleased-apps.mjs';

export const ACTIVE_RUN_STATUSES = Object.freeze(new Set(['queued', 'waiting', 'in_progress', 'requested', 'pending']));

function defaultGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

export function listActiveWorkflowRuns({ gh, repo, workflow, tag }) {
  const active = [];
  for (let page = 1; ; page += 1) {
    const raw = gh([
      'api',
      `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(tag)}&per_page=100&page=${page}`,
    ]);
    const payload = JSON.parse(raw);
    const runs = payload?.workflow_runs ?? [];
    for (const run of runs) {
      if (run?.head_branch === tag && ACTIVE_RUN_STATUSES.has(run?.status)) {
        active.push(run);
      }
    }
    if (runs.length < 100) break;
  }
  return active;
}

export function dispatchNativeRelease({
  app,
  tag,
  sources,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  gh = defaultGh,
  log = console.log,
}) {
  if (!app || !tag) throw new Error('Usage: dispatch-native-release.mjs APP TAG [--ref GIT_REF]');
  const localSources = sources.filter((source) => !source.external);
  if (!localSources.length) {
    log(`${app}: no native command line`);
    return { started: [], skippedComplete: [], skippedActive: [] };
  }
  const release = readExistingRelease(gh, tag);
  if (!release) {
    throw new Error(`${app}: release ${tag} does not exist; refusing to start native builds`);
  }
  if (release.isDraft) {
    throw new Error(`${app}: release ${tag} is still a draft; refusing to start native builds`);
  }

  const started = [];
  const skippedComplete = [];
  const skippedActive = [];
  for (const source of localSources) {
    const missing = missingNativePlatforms([source], release);
    if (!missing.length) {
      log(`${app}: ${source.workflow} at ${tag} already has all expected native files; skipping`);
      skippedComplete.push(source.workflow);
      continue;
    }
    const activeRuns = listActiveWorkflowRuns({ gh, repo, workflow: source.workflow, tag });
    if (activeRuns.length) {
      const first = activeRuns[0];
      log(`${app}: ${source.workflow} already has an active run (${first.status}, #${first.id ?? 'unknown'}) for ${tag}; skipping`);
      skippedActive.push(source.workflow);
      continue;
    }
    gh(['workflow', 'run', source.workflow, '--ref', tag, '-f', `${source.publishInput}=true`]);
    log(`${app}: started ${source.workflow} at ${tag} (missing: ${missing.join(', ')})`);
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
  dispatchNativeRelease({
    app,
    tag,
    sources,
    repo: values.repo || process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  });
}
