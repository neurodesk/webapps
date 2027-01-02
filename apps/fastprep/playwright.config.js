import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4529,
  previewCommand: 'node node_modules/vite/bin/vite.js preview --port 4529 --strictPort --host localhost',
  buildCommand: 'pnpm run runtime && node node_modules/vite/bin/vite.js build && node ../../scripts/theme-app-dist.mjs --app fastprep',
  serverTimeout: 300_000,
  workers: 1,
  use: { ...gpuBrowser, screenshot: 'only-on-failure' },
});
