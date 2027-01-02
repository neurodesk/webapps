import { defineConfig } from '@playwright/test';
import { e2eTier } from './e2e-tier.mjs';
import { withBrowserBuild } from './playwright-build.mjs';

export function staticAppPlaywrightConfig({
  port,
  host = 'localhost',
  basePath = '',
  command,
  buildCommand,
  url,
  reuseExistingServer = !process.env.CI,
  serverTimeout = 60_000,
  use = {},
  ...overrides
}) {
  const baseURL = `http://${host}:${port}${basePath}`;
  const { launchOptions: userLaunchOptions, ...restUse } = use;
  const executablePath = process.env.PW_EXECUTABLE_PATH
    ? { executablePath: process.env.PW_EXECUTABLE_PATH }
    : {};
  const mergedLaunchOptions = userLaunchOptions || process.env.PW_EXECUTABLE_PATH
    ? { ...executablePath, ...userLaunchOptions }
    : undefined;
  const serverCommand = command
    ? (buildCommand ? withBrowserBuild(command, buildCommand) : command)
    : `pnpm vendor && bash web/run.sh ${port}`;
  const serverUrl = url ?? (command ? baseURL : `${baseURL}/harness.html`);
  return defineConfig({
    ...e2eTier,
    testDir: './e2e',
    webServer: {
      command: serverCommand,
      url: serverUrl,
      reuseExistingServer,
      timeout: serverTimeout,
    },
    use: {
      baseURL,
      ...restUse,
      ...(mergedLaunchOptions ? { launchOptions: mergedLaunchOptions } : {}),
    },
    ...overrides,
  });
}
