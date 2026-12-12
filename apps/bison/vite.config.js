import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { isolationFallback } from "../../scripts/lib/isolation-fallback-plugin.mjs";

export default neurodeskViteConfig({
  appId: "bison",
  plugins: [isolationFallback()],
  build: { target: "esnext", outDir: "dist", assetsInlineLimit: 0 },
  // @niivue/niimath is imported via @neurodesk/bison/browser; pre-bundling separates niimath.js from niimath.wasm in dev.
  optimizeDeps: { exclude: ["onnxruntime-web", "@niivue/niimath"] },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
