import { staticAppPlaywrightConfig } from '../../test-utils/playwright-static-app.mjs';

export default staticAppPlaywrightConfig({
  port: 4186,
  host: '127.0.0.1',
  basePath: '/',
  command: 'python3 -m http.server 4186 --bind 127.0.0.1 --directory dist',
  buildCommand: 'node ../../scripts/vendor-components.mjs && pnpm build',
  serverTimeout: 180_000,
  timeout: 60_000,
  workers: 1,
});
