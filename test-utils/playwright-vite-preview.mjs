import { withBrowserBuild } from './playwright-build.mjs';
import { defineConfig, devices } from '@playwright/test';
import { e2eTier } from './e2e-tier.mjs';

const SWIFTSHADER_WEBGL_ARGS = ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'];

function mergeLaunchOptions(launchOptions, webgl = false) {
  const executablePath = process.env.PW_EXECUTABLE_PATH
    ? { executablePath: process.env.PW_EXECUTABLE_PATH }
    : {};
  const extraArgs = webgl ? SWIFTSHADER_WEBGL_ARGS : [];
  if (!launchOptions && !process.env.PW_EXECUTABLE_PATH && !extraArgs.length) return undefined;
  const args = [...extraArgs, ...(launchOptions?.args ?? [])];
  return {
    ...executablePath,
    ...launchOptions,
    ...(args.length ? { args } : {}),
  };
}

// Playwright config for apps whose e2e suite runs against the BUILT output via
// `vite preview` (so deploy headers, worker/wasm asset paths and the base path
// are exercised — not just the dev server).
export function vitePreviewPlaywrightConfig({
  port,
  host = 'localhost',
  basePath = '/',
  previewCommand,
  buildCommand = 'pnpm build',
  serverTimeout = 180_000,
  reuseExistingServer = false,
  extraWebServers = [],
  // Enables SwiftShader WebGL in headless Chromium on `use.launchOptions.args`.
  webgl = false,
  // Adds a chromium project running SwiftShader via ANGLE — what NiiVue's own
  // e2e suite uses, and what makes WebGL2 available in headless Chromium on a
  // machine with no GPU.
  swiftShaderWebGL = false,
  // On a machine with http_proxy set, both Playwright's readiness probe and
  // Chromium itself would try to reach the local preview server through the
  // proxy, which answers 503. This exempts loopback before anything else runs.
  exemptLoopbackFromProxy = false,
  viewport,
  use = {},
  ...overrides
}) {
  if (exemptLoopbackFromProxy) {
    const noProxy = [process.env.NO_PROXY, process.env.no_proxy, host, 'localhost']
      .filter(Boolean).join(',');
    process.env.NO_PROXY = noProxy;
    process.env.no_proxy = noProxy;
  }
  const baseURL = `http://${host}:${port}${basePath}`;
  const { launchOptions: userLaunchOptions, ...restUse } = use;
  const mergedLaunchOptions = mergeLaunchOptions(userLaunchOptions, webgl);
  const primaryServer = {
    command: withBrowserBuild(
      previewCommand ?? `pnpm preview --port ${port} --strictPort --host ${host}`,
      buildCommand,
    ),
    url: baseURL,
    reuseExistingServer,
    timeout: serverTimeout,
  };
  return defineConfig({
    ...e2eTier,
    testDir: './e2e',
    webServer: extraWebServers.length ? [primaryServer, ...extraWebServers] : primaryServer,
    use: {
      baseURL,
      ...(viewport ? { viewport } : {}),
      ...restUse,
      ...(mergedLaunchOptions ? { launchOptions: mergedLaunchOptions } : {}),
    },
    ...(swiftShaderWebGL
      ? {
          projects: [
            {
              name: 'chromium',
              use: {
                ...devices['Desktop Chrome'],
                headless: true,
                launchOptions: mergeLaunchOptions({
                  args: [
                    '--use-gl=angle',
                    '--use-angle=swiftshader',
                    '--enable-unsafe-swiftshader',
                    ...(viewport ? [`--window-size=${viewport.width},${viewport.height}`] : []),
                    ...(exemptLoopbackFromProxy ? ['--no-proxy-server'] : []),
                  ],
                }),
              },
            },
          ],
        }
      : {}),
    ...overrides,
  });
}

// Shared Playwright config for subpath apps (tables, OMOP, genomics, etc.)
// served on 127.0.0.1/<id>/ with service workers blocked so page.route sees requests.
export function appPreviewPlaywrightConfig(id, port, { use = {}, ...overrides } = {}) {
  return vitePreviewPlaywrightConfig({
    host: '127.0.0.1',
    port,
    basePath: `/${id}/`,
    timeout: 90_000,
    ...overrides,
    use: { serviceWorkers: 'block', ...use },
  });
}
