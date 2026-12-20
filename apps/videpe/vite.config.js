import { defineConfig } from 'vitest/config';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';
import { loadAppContract } from '../../scripts/lib/app-automation.mjs';
import { writeRuntimeCacheManifest } from '../../scripts/lib/runtime-cache.mjs';
import { contractJsonSchema } from '../../packages/desktop/src/contracts.js';
import metadata from './package.json' with { type: 'json' };

function runtimeCachePlugin() {
  let distDir;
  return {
    name: 'videpe-runtime-cache',
    apply: 'build',
    configResolved(config) {
      distDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      await writeRuntimeCacheManifest({ distDir });
    },
  };
}

function automationContractPlugin() {
  return {
    name: 'videpe-automation-contract',
    async generateBundle() {
      const contract = await loadAppContract({ id: 'videpe' }, metadata.version);
      this.emitFile({ type: 'asset', fileName: 'automation.json', source: JSON.stringify(contract, null, 2) });
      this.emitFile({ type: 'asset', fileName: 'automation.schema.json', source: JSON.stringify(contractJsonSchema(), null, 2) });
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        if (!new URL(request.url || '/', 'http://localhost').pathname.endsWith('/automation.json')) return next();
        const contract = await loadAppContract({ id: 'videpe' }, metadata.version);
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(contract));
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  base: process.env.WEBAPPS_BASE_PATH || (mode === 'test' ? '/' : '/videpe/'),
  plugins: [tailwindcss(), react(), svgr(), runtimeCachePlugin(), automationContractPlugin()],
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
  worker: {
    format: 'es',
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
}));
