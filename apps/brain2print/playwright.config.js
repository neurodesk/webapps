import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4506,
  use: { ...gpuBrowser },
});
