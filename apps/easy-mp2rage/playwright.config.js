import { staticAppPlaywrightConfig } from '../../test-utils/playwright-static-app.mjs';

export default staticAppPlaywrightConfig({
  port: 4329,
  basePath: '/',
  command: 'node ../../scripts/dev-server.mjs --dir dist --port 4329',
  buildCommand: 'node ../../scripts/build-static.mjs && node ../../scripts/theme-app-dist.mjs --app easy-mp2rage',
});
