import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "pa-ceph",
  server: { host: "127.0.0.1", port: 4264 },
  preview: { host: "127.0.0.1", port: 4264 },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
