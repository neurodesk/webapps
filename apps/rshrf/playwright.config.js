import { vitePreviewPlaywrightConfig } from '../../test-utils/playwright-vite-preview.mjs';

const port = Number(process.env.PLAYWRIGHT_PORT || 4571);

export default vitePreviewPlaywrightConfig({
  port: port,
  host: '127.0.0.1',
  workers: 1,
  use: {
    serviceWorkers: 'block',
    launchOptions: { args: process.platform === 'linux' ? ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'] : [] },
  },
});
