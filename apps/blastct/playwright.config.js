import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4505,
  host: '127.0.0.1',
  webgl: true,
  timeout: 240000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
