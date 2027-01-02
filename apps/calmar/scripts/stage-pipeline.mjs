import { cp, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { rewriteStagedAppPackage } from '../../../scripts/lib/vendor-scientific-libs.mjs';

const repoRoot = resolve('../..');
const appRoot = resolve('web');

await mkdir('web/vendor/calmar', { recursive: true });
await cp('../../packages/calmar/src', 'web/vendor/calmar/src', { recursive: true });
await rewriteStagedAppPackage({
  repoRoot,
  appRoot,
  destDir: resolve('web/vendor/calmar/src'),
  extraSpecifiers: {
    '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
    '@neurodesk/webapp-components/volume': 'volume/index.js',
  },
});

// The disconnectome engine (nii2tvx WebAssembly) for the knowledge-base report's
// tract-disconnection stage; the Disconnectome app shares the same package.
await mkdir('web/vendor/nii2tvx', { recursive: true });
await cp('../../packages/nii2tvx/src', 'web/vendor/nii2tvx/src', { recursive: true });
await cp('../../packages/nii2tvx/wasm', 'web/vendor/nii2tvx/wasm', { recursive: true });
// The disconnectome worker cannot resolve workspace imports through the page's import map.
await rewriteStagedAppPackage({
  repoRoot,
  appRoot,
  destDir: resolve('web/vendor/nii2tvx/src'),
  extraSpecifiers: {
    '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
  },
});
for (const file of ['web/vendor/nii2tvx/src/index.js', 'web/vendor/nii2tvx/src/nifti.js']) {
  const staged = await readFile(file, 'utf8');
  if (/(?:from|import\s*\()\s*['"]@neurodesk\//.test(staged)) {
    throw new Error(`Resolve remaining nii2tvx workspace imports in ${file} for the disconnectome worker.`);
  }
}
const entrySource = await readFile('web/vendor/nii2tvx/src/index.js', 'utf8');
if (!entrySource.includes('vendor/webapp-components/src/')) {
  throw new Error('Keep the vendored component path in nii2tvx so site assembly can redirect it to the shared runtime.');
}
// Keep the nested-worker probe inside CALMaR's app-scoped wasm/ directory so
// GitHub Pages COI service-worker isolation covers it just like ORT's threads.
await mkdir('web/wasm', { recursive: true });
await cp('../../packages/components/src/worker/nested-worker-probe.js', 'web/wasm/nested-worker-probe.js');
