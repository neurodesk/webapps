// Per-app static build. Fully static ./dist, no backend.
// Large ONNX/WASM assets are NOT bundled — they live in public/ or are fetched from
// the model host named in models/<app>.manifest.json.
// Base path (registry: /zarro/), worker format, dev/preview COOP/COEP headers
// and the production _headers file come from the shared helper.
import { readFile } from "node:fs/promises";
import { neurodeskViteConfig } from "../../scripts/lib/vite-app-config.mjs";
import { openingAssets } from "./scripts/opening-assets.mjs";

const appThemeUrl = new URL("../../site/app-theme.css", import.meta.url);

function neurodeskDevTheme() {
  return {
    name: "neurodesk-dev-theme",
    apply: "serve",
    async transformIndexHtml(html) {
      const theme = await readFile(appThemeUrl, "utf8");
      return {
        html: html.replace(
          /<html\b/i,
          '<html data-neurodesk-app="zarro" data-neurodesk-theme="dark"',
        ),
        tags: [{
          tag: "style",
          attrs: { "data-neurodesk-app-theme": "" },
          children: theme,
          injectTo: "head",
        }],
      };
    },
  };
}

// Vite 6's build-import-analysis hoists `const { X } = await import(m).then(e => e.ns)`
// into `__vitePreload(async () => { const { X } = await import(m); return { X }; }).then(e => e.ns)`,
// which drops Rolldown's namespace accessor `.ns` and returns `undefined`.
// Wrapping the dynamic import in `Promise.resolve(...)` preserves code-splitting
// and preloading while keeping `.then(e => e.ns)` intact.
function fixRolldownNamespaceDynamicImports() {
  return {
    name: "fix-rolldown-namespace-dynamic-imports",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@niivue/nv-ext-tile/dist/")) return null;
      const rewritten = code.replace(
        /\bimport\((["'][^"']+["'])\)\.then\(\((\w+)\)\s*=>\s*\2\.(\w+)\)/g,
        "Promise.resolve(import($1)).then(($2) => $2.$3)",
      );
      return rewritten === code ? null : { code: rewritten, map: null };
    },
  };
}

export default neurodeskViteConfig({
  appId: "zarro",
  // Production gets this palette from theme-app-dist.mjs. Inject the same
  // shared tokens in Vite so the live-development entrypoint is not blue.
  plugins: [fixRolldownNamespaceDynamicImports(), neurodeskDevTheme(), openingAssets()],
  build: {
    target: "es2022",
    outDir: "dist",
    assetsInlineLimit: 0,
    // Download both scripts in parallel. The small share-link reader can
    // start the active layer's metadata before the viewer finishes loading.
    rollupOptions: {
      output: {
        manualChunks: {
          startup: ["./src/startup.ts", "vite/modulepreload-polyfill"],
          viewer: ["./src/viewer.ts"],
        },
      },
    },
  },
});
