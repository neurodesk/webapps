import { defineConfig } from "@playwright/test";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";
import { e2eTier } from "../../test-utils/e2e-tier.mjs";

const port = Number(process.env.PLAYWRIGHT_PORT || 4187);

export default defineConfig({
  ...e2eTier,
  testDir: "./e2e",
  timeout: 240_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    serviceWorkers: "block",
    launchOptions: { args: ["--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader"] },
  },
  webServer: {
    command: withBrowserBuild(`pnpm preview --port ${port} --strictPort`),
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
