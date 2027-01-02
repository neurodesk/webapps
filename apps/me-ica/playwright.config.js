import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

export default vitePreviewPlaywrightConfig({
  port: 4546,
  workers: 1,
  use: {
    serviceWorkers: 'block',
    launchOptions: { args: process.platform === 'linux' ? ['--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan', '--disable-vulkan-surface'] : [] },
  },
});
