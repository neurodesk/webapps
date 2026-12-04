#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { findApp, loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import { stageAppLicenses } from './lib/license-staging.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const appId = option('--app');
if (!appId) throw new Error('Usage: node scripts/stage-app-licenses.mjs --app <app-id> [--out <dir>]');

const registry = await loadAppsRegistry();
const app = findApp(registry, appId);
const distDir = option('--out') ? resolve(option('--out')) : join(repoRoot, 'apps', app.id, 'dist');
const staged = await stageAppLicenses({ repoRoot, app, distDir });
console.log(`Staged ${staged.length} license/notice file(s) for ${app.id} -> ${distDir}`);
