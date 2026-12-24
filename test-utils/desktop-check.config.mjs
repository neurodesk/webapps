// Runs one app's desktop check in Chromium on its production build.
// The app is the working directory; scripts/desktop-check.mjs sets it.
import { basename, join } from 'node:path';
import { defineConfig } from '@playwright/test';
import { resolveAppTimeoutMs } from '../scripts/desktop/smoke-timeouts.mjs';

const directory = process.cwd();

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: 'desktop-check.spec.mjs',
  outputDir: join(directory, 'test-results/desktop-check'),
  timeout: resolveAppTimeoutMs(basename(directory), { workflows: true }),
  retries: process.env.CI ? 1 : 0,
  // No WebGPU, so the apps compute on the CPU. White matter lesions needs over 20 minutes on
  // software WebGPU here; in the Linux desktop suite that fails early and it uses the CPU too.
  // The server sends the isolation headers, and page.route does not see a service worker's requests.
  use: { serviceWorkers: 'block' },
});
