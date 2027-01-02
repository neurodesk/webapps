import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4189,
  host: '127.0.0.1',
  basePath: '/brain-extraction/',
  webgl: true,
  timeout: 120000,
  workers: 1,
});
