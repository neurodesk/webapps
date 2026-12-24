// Runs one app's desktop check in Chromium on its production build.
// The app is the working directory; scripts/desktop-check.mjs sets it.
import { basename, join } from 'node:path';
import { defineConfig } from '@playwright/test';
import { resolveAppTimeoutMs } from '../scripts/desktop/smoke-timeouts.mjs';
import { gpuBrowser } from './hardware-gpu.mjs';

const directory = process.cwd();

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: 'desktop-check.spec.mjs',
  outputDir: join(directory, 'test-results/desktop-check'),
  timeout: resolveAppTimeoutMs(basename(directory), { workflows: true }),
  retries: process.env.CI ? 1 : 0,
  // WebGPU and WebGL render in software, as in the Linux desktop suite. The server sends the
  // isolation headers, and page.route does not see a service worker's requests.
  use: { ...gpuBrowser, serviceWorkers: 'block' },
});
