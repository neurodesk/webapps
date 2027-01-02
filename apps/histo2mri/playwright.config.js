import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.HISTO2MRI_E2E_PORT || 4536);

export default vitePreviewPlaywrightConfig({
  port: port,
});
