import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';
import { gpuBrowser } from '../../test-utils/hardware-gpu.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4518,
  use: { ...gpuBrowser },
});
