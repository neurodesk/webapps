import { defineConfig } from "@playwright/test";
import { withBrowserBuild } from "../../test-utils/playwright-build.mjs";

export default defineConfig({
  testDir: "./e2e",
  timeout: 120000,
  webServer: {
    command: withBrowserBuild("pnpm preview --port 4173 --strictPort"),
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
  },
  use: { baseURL: "http://localhost:4173" },
});
