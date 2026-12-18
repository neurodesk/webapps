import { defineConfig } from "@playwright/test";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";

export default defineConfig({
  testDir: "./e2e",
  timeout: 120000,
  use: {
    baseURL: "http://localhost:4173",
    acceptDownloads: true,
  },
  webServer: {
    command: withBrowserBuild("pnpm preview"),
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
});
