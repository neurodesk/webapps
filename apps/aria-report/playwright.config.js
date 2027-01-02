import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4249,
  host: '127.0.0.1',
  basePath: '/aria-report/',
  webgl: true,
  timeout: 600000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
