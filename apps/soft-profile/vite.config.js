import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "soft-profile",
  server: { host: "127.0.0.1", port: 4267 },
  preview: { host: "127.0.0.1", port: 4267 },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
