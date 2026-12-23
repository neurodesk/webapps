#!/usr/bin/env node
// Runs an app's desktop check (scripts/desktop/workflows.mjs) in Chromium against its build, so a
// pull request that breaks it fails before the nightly desktop suite does.
// Usage: pnpm --filter <app> build && node scripts/desktop-check.mjs <app>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hardwareWorkflowApps } from './desktop/ci-apps.mjs';

const root = resolve(import.meta.dirname, '..');

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().on('error', fail).listen(0, () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

const app = process.argv[2];
if (!app) throw new Error('Usage: node scripts/desktop-check.mjs <app>');
if (hardwareWorkflowApps.has(app)) {
  console.log(`The nightly suite does not run the desktop check of ${app} (hardwareWorkflowApps in scripts/desktop/ci-apps.mjs).`);
} else {
  const build = join(root, 'apps', app, 'dist');
  if (!existsSync(join(build, 'index.html'))) throw new Error(`${app} has no build: run pnpm --filter ${app} build`);
  // The site serves an app at /<id>/, and some builds only work there.
  const site = mkdtempSync(join(tmpdir(), 'desktop-check-'));
  symlinkSync(build, join(site, app), 'junction');
  try {
    const playwright = join(createRequire(import.meta.url).resolve('@playwright/test/package.json'), '../cli.js');
    const { status } = spawnSync(process.execPath, [playwright, 'test', '--config', join(root, 'test-utils/desktop-check.config.mjs')], {
      cwd: join(root, 'apps', app),
      stdio: 'inherit',
      env: { ...process.env, DESKTOP_CHECK_SITE: site, DESKTOP_CHECK_PORT: String(await freePort()) },
    });
    process.exitCode = status ?? 1;
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
}
