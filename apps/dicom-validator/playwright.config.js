import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 44817);

export default vitePreviewPlaywrightConfig({
  port,
  timeout: 120_000,
  reuseExistingServer: false,
});
