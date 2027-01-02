import { readFile } from "node:fs/promises";
import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";

// The BSD-3-Clause and Boost notices of the ported code, the model and clipper-lib ship with the build.
function notices() {
  return {
    name: "stardist-notices",
    async generateBundle() {
      for (const fileName of ["LICENSE", "NOTICE"]) {
        this.emitFile({ type: "asset", fileName, source: await readFile(new URL(fileName, import.meta.url)) });
      }
    },
  };
}

// One shared owner supplies the app path, dev shell, theme, and isolation policy.
export default neurodeskViteConfig({
  plugins: [notices()],
  build: { target: "esnext" },
  optimizeDeps: { exclude: ["onnxruntime-web"] },
});
