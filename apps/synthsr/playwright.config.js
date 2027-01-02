import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4174,
  host: '127.0.0.1',
  basePath: '/synthsr/',
  previewCommand: 'node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4174 --strictPort',
  buildCommand: 'node node_modules/vite/bin/vite.js build && node ../../scripts/theme-app-dist.mjs --app synthsr',
  timeout: 300_000,
  workers: 1,
  use: { ...gpuBrowser, screenshot: 'only-on-failure' },
});
