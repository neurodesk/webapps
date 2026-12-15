import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 120000,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:4193",
    headless: true,
    acceptDownloads: true,
  },
  webServer: {
    command: "pnpm preview --host 127.0.0.1 --port 4193 --strictPort",
    url: "http://127.0.0.1:4193",
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
