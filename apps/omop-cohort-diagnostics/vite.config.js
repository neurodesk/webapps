import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  appId: "omop-cohort-diagnostics",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
