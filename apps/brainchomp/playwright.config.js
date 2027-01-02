import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.BRAINCHOMP_E2E_PORT || 4199);

export default vitePreviewPlaywrightConfig({
  port: port,
});
