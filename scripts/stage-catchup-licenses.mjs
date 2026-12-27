#!/usr/bin/env node
// Extracted with license-staging.mjs from the workflow commit. Use the checkout's
// registry parser so its schema, repoRoot and installed yaml all match the build.
import { execFileSync } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageAppLicenses } from './lib/license-staging.mjs';

const { findApp, loadAppsRegistry, repoRoot } = await import(pathToFileURL(resolve('scripts/lib/apps-registry.mjs')));
const app = findApp(await loadAppsRegistry(), process.argv[2]);
const appDir = join(repoRoot, 'apps', app.id);

// The November release predates the MIT default (#989) and the app licenses
// and notices added in #1007. Later notices describe newer dependencies.
const novemberRelease = 'd93c951fa6d763265e21113862394aeddcc6af59';
const licensePolicy = '22f0496bb801c933fdd30e4dfc9f0cdeda6bce77';
const supplements = new Map([
  ['dicomview', ['LICENSE']],
  ['reproin', ['LICENSE']],
  ['disconnectome', ['apps/disconnectome/LICENSE', 'apps/disconnectome/NOTICE']],
  ['me-ica', ['apps/me-ica/LICENSE', 'apps/me-ica/NOTICE']],
]);

const added = [];
try {
  if (process.env.GITHUB_SHA === novemberRelease) {
    for (const path of supplements.get(app.id) ?? []) {
      const target = join(appDir, basename(path));
      const text = execFileSync('git', ['show', `${licensePolicy}:${path}`], { cwd: repoRoot });
      await writeFile(target, text, { flag: 'wx' });
      added.push(target);
    }
  }
  const staged = await stageAppLicenses({ repoRoot, app, distDir: join(appDir, 'dist') });
  console.log(`Staged ${staged.length} license/notice file(s) for ${app.id}`);
} finally {
  await Promise.all(added.map((path) => unlink(path)));
}
