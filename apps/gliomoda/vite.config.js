import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { isolationFallback } from "../../scripts/lib/isolation-fallback-plugin.mjs";
import { mindgrabAssets, mindgrabFromAssetPath } from "../../scripts/lib/mindgrab-asset-path-plugin.mjs";

const require = createRequire(import.meta.resolve("@neurodesk/brain-extraction/mindgrab"));
const mindgrabPkg = require.resolve("@brainchop/core/package.json");
const betRoot = new URL("../../packages/brain-extraction/wasm/", import.meta.url);
const betFiles = new Map(["LICENSE", "bet.wasm"].map((name) => [`bet/${name}`, new URL(name, betRoot)]));

function betAssets() {
  let base = "/";
  return {
    name: "bet-wasm-assets",
    configResolved(config) { base = config.base; },
    async generateBundle() {
      for (const [fileName, path] of betFiles) this.emitFile({ type: "asset", fileName, source: await readFile(path) });
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const pathname = request.url?.split("?")[0] ?? "";
        const path = pathname.startsWith(base) ? betFiles.get(pathname.slice(base.length)) : undefined;
        if (!path) return next();
        try {
          response.setHeader("Content-Type", pathname.endsWith(".wasm") ? "application/wasm" : "text/plain");
          response.end(await readFile(path));
        } catch (error) { next(error); }
      });
    },
  };
}

export default neurodeskViteConfig({
  appId: "gliomoda",
  plugins: [
    betAssets(),
    mindgrabAssets({ packageJson: mindgrabPkg, models: ["mindgrab"] }),
    isolationFallback(),
  ],
  worker: { plugins: () => [mindgrabFromAssetPath()] },
  build: { target: "esnext", outDir: "dist", assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ["onnxruntime-web", "@brainchop/core"] },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
