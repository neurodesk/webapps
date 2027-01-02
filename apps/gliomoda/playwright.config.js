import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4231,
  host: '127.0.0.1',
  basePath: '/gliomoda/',
  webgl: true,
  timeout: 120000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
