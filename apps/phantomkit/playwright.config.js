import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 4561);

export default vitePreviewPlaywrightConfig({
  port: port,
});
