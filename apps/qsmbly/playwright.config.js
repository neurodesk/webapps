import { staticAppPlaywrightConfig } from '../../test-utils/playwright-static-app.mjs';

export default staticAppPlaywrightConfig({
  port: 4328,
  basePath: '/',
  command: 'pnpm vendor && node ../../scripts/dev-server.mjs --dir . --port 4328',
});
