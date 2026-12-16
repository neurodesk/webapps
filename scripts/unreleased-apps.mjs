#!/usr/bin/env node
// Inspect or emit GitHub Actions outputs for apps whose package.json version has
// no published release yet, or whose release lacks expected native CLI archives.
// Usage: node scripts/unreleased-apps.mjs [--github-output] [--json]
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { nativeReleases, portableSpecs } from './lib/native-releases.mjs';
import { planUnreleasedApps, versionCommit } from './lib/unreleased-apps.mjs';

const { values } = parseArgs({
  options: {
    'github-output': { type: 'boolean' },
    json: { type: 'boolean' },
  },
});

const headers = { accept: 'application/vnd.github+json' };
if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;

async function allReleases() {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(`https://api.github.com/repos/neurodesk/webapps/releases?per_page=100&page=${page}`, { headers });
    if (!response.ok) throw new Error(`releases page ${page}: HTTP ${response.status}`);
    const batch = await response.json();
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

const registry = await loadAppsRegistry();
const apps = await Promise.all(registry.apps.map(async (app) => {
  const manifest = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
  return { id: app.id, version: manifest.version };
}));
const natives = nativeReleases(await portableSpecs());
const plan = planUnreleasedApps({ apps, releases: await allReleases(), natives });
const untagged = plan.untagged.map((entry) => ({
  ...entry,
  commit: versionCommit(entry.id, entry.version, { cwd: repoRoot }) ?? 'HEAD',
}));
const result = { untagged, unbuilt: plan.unbuilt };

if (values['github-output']) {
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
  console.log(`Untagged (${untagged.length}): ${untagged.map((e) => `${e.id}@${e.version} (${e.commit.slice(0, 7)})`).join(', ') || 'none'}`);
  console.log(`Unbuilt native (${plan.unbuilt.length}): ${plan.unbuilt.map((e) => `${e.tag} [${e.missingPlatforms.join(', ')}]`).join(', ') || 'none'}`);
}
