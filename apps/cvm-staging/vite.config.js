import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "cvm-staging",
  server: { host: "127.0.0.1", port: 4266 },
  preview: { host: "127.0.0.1", port: 4266 },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
