#!/usr/bin/env node
// Inspect unreleased apps or emit the final pinned GitHub Actions release plan
// (for apps=affected, apps=unreleased, or an explicit comma-separated list).
// Usage: node scripts/unreleased-apps.mjs [--plan --apps VALUE [--base SHA]] [--github-output] [--json]
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';
import {
  buildReleasePlan,
  planUnreleasedApps,
  requireVersionCommits,
  versionCommit,
} from './lib/unreleased-apps.mjs';

export function listRepositoryReleases({
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim(),
} = {}) {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const batch = JSON.parse(gh(['api', `repos/${repo}/releases?per_page=100&page=${page}`]));
    if (!Array.isArray(batch)) {
      throw new Error(`releases page ${page}: expected JSON array`);
    }
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

function runAppPlanCli(args) {
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  const output = execFileSync(process.execPath, [join(repoRoot, 'scripts/app-plan.mjs'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(output);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({
    options: {
      plan: { type: 'boolean', default: false },
      apps: { type: 'string' },
      base: { type: 'string' },
      'github-output': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const registry = await loadAppsRegistry();
  const apps = await Promise.all(registry.apps.map(async (app) => {
    const manifest = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
    return { id: app.id, version: manifest.version };
  }));
  const natives = nativeReleases(await portableSpecs());
  const releases = listRepositoryReleases();

  if (values.plan) {
    const plan = buildReleasePlan({
      appsInput: values.apps ?? process.env.APPS,
      base: values.base ?? process.env.BASE_SHA ?? 'HEAD~1',
      apps,
      releases,
      natives,
      runAppPlan: runAppPlanCli,
      resolveCommit: (appId, version) => versionCommit(appId, version, { cwd: repoRoot }),
      notice: (message) => {
        if (process.env.GITHUB_ACTIONS) console.log(`::notice::${message}`);
        console.error(message);
      },
    });
    if (values['github-output']) {
      const lines = [
        `release_apps=${JSON.stringify(plan.releaseApps)}`,
        `has_release_apps=${plan.hasReleaseApps}`,
        `unbuilt_releases=${JSON.stringify(plan.unbuiltReleases)}`,
        `has_unbuilt_releases=${plan.hasUnbuiltReleases}`,
      ];
      const out = process.env.GITHUB_OUTPUT;
      if (out) await appendFile(out, `${lines.join('\n')}\n`);
      else console.log(lines.join('\n'));
    } else if (values.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`Release apps (${plan.releaseApps.include.length}): ${plan.releaseApps.include.map((e) => `${e.app} (${e.commit.slice(0, 7)})`).join(', ') || 'none'}`);
      console.log(`Unbuilt native (${plan.unbuiltReleases.include.length}): ${plan.unbuiltReleases.include.map((e) => `${e.tag} [${e.missingPlatforms.join(', ')}]`).join(', ') || 'none'}`);
    }
  } else {
    const releasableIds = new Set(registry.apps.filter((app) => app.ci.release).map((app) => app.id));
    const plan = planUnreleasedApps({ apps, releases, natives });
    const untagged = plan.untagged.map((entry) => ({
      ...entry,
      commit: versionCommit(entry.id, entry.version, { cwd: repoRoot }),
    }));
    const result = { untagged, unbuilt: plan.unbuilt };

    if (values['github-output']) {
      requireVersionCommits(untagged, { onlyIds: releasableIds });
      const out = process.env.GITHUB_OUTPUT;
      const lines = [
        `untagged_apps=${untagged.map((entry) => entry.id).join(',')}`,
        `untagged_commits=${JSON.stringify(Object.fromEntries(untagged.map((entry) => [entry.id, entry.commit])))}`,
        `unbuilt_releases=${JSON.stringify({ include: plan.unbuilt })}`,
        `has_unbuilt_releases=${plan.unbuilt.length > 0}`,
      ];
      if (out) await appendFile(out, `${lines.join('\n')}\n`);
      else console.log(lines.join('\n'));
    } else if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Untagged (${untagged.length}): ${untagged.map((e) => `${e.id}@${e.version} (${e.commit ? e.commit.slice(0, 7) : 'unknown'})`).join(', ') || 'none'}`);
      console.log(`Unbuilt native (${plan.unbuilt.length}): ${plan.unbuilt.map((e) => `${e.tag} [${e.missingPlatforms.join(', ')}]`).join(', ') || 'none'}`);
    }
  }
}
