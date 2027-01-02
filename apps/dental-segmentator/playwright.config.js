import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4282,
  host: '127.0.0.1',
  timeout: 300000,
  use: { acceptDownloads: true },
});
