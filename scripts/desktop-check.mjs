#!/usr/bin/env node
// Runs an app's desktop check (scripts/desktop/workflows.mjs) in Chromium against its build, so a
// pull request that breaks it fails before the nightly desktop suite does.
// Usage: pnpm --filter <app> build && node scripts/desktop-check.mjs <app>
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { hardwareWorkflowApps } from './desktop/workflow-apps.mjs';

const root = resolve(import.meta.dirname, '..');

const app = process.argv[2];
if (!app) throw new Error('Usage: node scripts/desktop-check.mjs <app>');
if (hardwareWorkflowApps.has(app)) {
  console.log(`The nightly suite does not run the desktop check of ${app} (hardwareWorkflowApps in scripts/desktop/workflow-apps.mjs).`);
} else {
  if (!existsSync(join(root, 'apps', app, 'dist/index.html'))) throw new Error(`${app} has no build: run pnpm --filter ${app} build`);
  const playwright = join(createRequire(import.meta.url).resolve('@playwright/test/package.json'), '../cli.js');
  const { status } = spawnSync(process.execPath, [playwright, 'test', '--config', join(root, 'test-utils/desktop-check.config.mjs')], {
    cwd: join(root, 'apps', app),
    stdio: 'inherit',
  });
  process.exitCode = status ?? 1;
}
