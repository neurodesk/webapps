import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "variant-effects",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
