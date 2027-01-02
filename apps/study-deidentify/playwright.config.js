import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

// NiiVue's WebGPU viewer needs Chromium's software adapter on headless Linux runners.
const softwareWebGpu = [
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  ...(process.platform === 'linux'
    ? ['--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan', '--disable-vulkan-surface']
    : []),
];

export default vitePreviewPlaywrightConfig({
  port: 4578,
  expect: { timeout: 20_000 },
  // One run at a time: each defacing run starts its own niimath and dcm2niix workers.
  workers: 1,
  // Let Playwright intercept example requests for failure, retry and cancellation.
  use: {
    serviceWorkers: 'block',
    launchOptions: { args: softwareWebGpu },
  },
});
