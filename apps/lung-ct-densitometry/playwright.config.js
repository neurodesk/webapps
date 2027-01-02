import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4544,
  timeout: 120000,
  use: { acceptDownloads: true },
});
