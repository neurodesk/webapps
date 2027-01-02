import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4191,
  host: '127.0.0.1',
  basePath: '/white-matter-lesions/',
  webgl: true,
  timeout: 120000,
  workers: 1,
});
