import { defineConfig } from 'vitest/config';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { fileURLToPath, URL } from 'node:url';
import { neurodeskViteConfig } from '../../scripts/lib/vite-app-config.mjs';

// src/index.css already imports @neurodesk/webapp-components/styles/base.css into layer(base)
// before imaging-workspace.css in layer(components). Tailwind v4 does not recursively inline
// imaging-workspace.css's nested `@import url('./base.css')`, leaving a literal `@import "./base.css";`
// that would 404 at runtime; strip that duplicate nested import after Tailwind compiles CSS.
const DUPLICATE_BASE_CSS_IMPORT = /@import\s+(?:url\()?['"]\.\/base\.css['"]\)?;\s*/g;

function stripDuplicateBaseCssImport() {
  return {
    name: 'videpe-strip-duplicate-base-css-import',
    enforce: 'post',
    transform(code, id) {
      if (!id.endsWith('.css')) return null;
      const stripped = code.replace(DUPLICATE_BASE_CSS_IMPORT, '');
      return stripped === code ? null : { code: stripped, map: null };
    },
    generateBundle(_options, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type === 'asset' && asset.fileName.endsWith('.css') && typeof asset.source === 'string') {
          asset.source = asset.source.replace(DUPLICATE_BASE_CSS_IMPORT, '');
        }
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) =>
  neurodeskViteConfig({
    appId: 'videpe',
    ...(mode === 'test' ? { base: '/' } : {}),
    plugins: [tailwindcss(), react(), svgr(), stripDuplicateBaseCssImport()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    // @niivue/dicom-loader's dcm2niix dependency ships a WASM binary + ES module worker that
    // Vite's pre-bundler mishandles by default — exclude it and build workers as ES modules.
    optimizeDeps: {
      exclude: ['@niivue/dcm2niix'],
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: './src/test/setup.js',
      include: ['src/**/*.{test,spec}.{js,jsx}'],
      server: {
        deps: {
          inline: ['convex-hull'],
        },
      },
    },
  })
);
