import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4194,
  host: '127.0.0.1',
  basePath: '/brainqcnet/',
  webgl: true,
  timeout: 120000,
  workers: 1,
});
