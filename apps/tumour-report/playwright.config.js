import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4587,
  host: '127.0.0.1',
  basePath: '/tumour-report/',
  webgl: true,
  timeout: 180000,
  workers: 1,
  use: { serviceWorkers: 'block' },
});
