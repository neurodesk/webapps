import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4241,
  host: '127.0.0.1',
  basePath: '/dcm2niix/',
  workers: 1,
});
