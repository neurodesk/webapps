#!/usr/bin/env node
// Runs an app's desktop check (scripts/desktop/workflows.mjs) in Chromium against its build, so a
// pull request that breaks it fails before the nightly desktop suite does.
// Usage: pnpm --filter <app> build && node scripts/desktop-check.mjs <app>
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
// Checks that only the assembled suite can run.
const SUITE_ONLY = new Map([['syncro', 'it reads its example from the assembled suite and takes about 30 minutes']]);

const app = process.argv[2];
if (!app) throw new Error('Usage: node scripts/desktop-check.mjs <app>');
if (SUITE_ONLY.has(app)) {
  console.log(`The desktop check of ${app} runs in the standalone workflow only: ${SUITE_ONLY.get(app)}.`);
} else {
  const playwright = join(createRequire(import.meta.url).resolve('@playwright/test/package.json'), '../cli.js');
  const { status } = spawnSync(process.execPath, [playwright, 'test', '--config', join(root, 'test-utils/desktop-check.config.mjs')], {
    cwd: join(root, 'apps', app),
    stdio: 'inherit',
    env: { ...process.env, NEURODESK_E2E_PREBUILT: '1' },
  });
  process.exitCode = status ?? 1;
}
