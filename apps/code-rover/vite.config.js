import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

export default neurodeskViteConfig({
  appId: "code-rover",
  optimizeDeps: { include: ["@jupyterlite/pyodide-kernel/lib/worker"] },
  build: { target: "es2022", outDir: "dist", assetsInlineLimit: 0 },
});
