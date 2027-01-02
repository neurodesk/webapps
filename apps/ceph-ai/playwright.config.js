import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4281,
  host: '127.0.0.1',
  timeout: 180000,
  use: { acceptDownloads: true },
});
