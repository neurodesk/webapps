import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4287,
  host: '127.0.0.1',
  webgl: true,
  timeout: 180000,
  workers: 1,
});
