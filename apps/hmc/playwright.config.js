import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4288,
  basePath: '/hmc/',
  previewCommand: 'node node_modules/vite/bin/vite.js preview --port 4288 --strictPort --host localhost',
  use: { serviceWorkers: 'block' },
});
