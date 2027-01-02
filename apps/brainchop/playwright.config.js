import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.BRAINCHOP_E2E_PORT || 4198);

export default vitePreviewPlaywrightConfig({
  port: port,
});
