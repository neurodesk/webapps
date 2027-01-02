import { readFile } from 'node:fs/promises';
import { neurodeskViteConfig } from '../../scripts/lib/vite-app-config.mjs';
import { mindgrabFromAssetPath } from '../../scripts/lib/mindgrab-asset-path-plugin.mjs';

const syncroPackage = JSON.parse(await readFile(new URL('../../packages/syncro/package.json', import.meta.url), 'utf8'));
const appPackage = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
if (syncroPackage.version !== appPackage.version) {
  throw new Error('SYNcro app and package versions must match.');
}

function assets() {
  return {
    name: 'syncro-assets',
    async generateBundle() {
      for (const name of ['MNI152-LICENSE.txt']) {
        this.emitFile({
          type: 'asset',
          fileName: `data/${name}`,
          source: await readFile(new URL(`../../packages/syncro/data/${name}`, import.meta.url)),
        });
      }
    },
  };
}

// The workers always pass assetPath (mindgrab/), so MindGrab's bundled fallback modules and their WASM are left out.
export default neurodeskViteConfig({
  plugins: [assets()],
  worker: { plugins: () => [mindgrabFromAssetPath()] },
  build: { target: 'esnext' },
  optimizeDeps: { exclude: ['onnxruntime-web', '@neurodesk/runtime-support/niimath', '@brainchop/core'] },
  server: { port: 5175 },
  preview: { port: 5175 },
});
