import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  appId: "omop-strategus-studio",
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
