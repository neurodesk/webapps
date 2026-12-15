import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "dental-age",
  server: { host: "127.0.0.1", port: 4268 },
  preview: { host: "127.0.0.1", port: 4268 },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
