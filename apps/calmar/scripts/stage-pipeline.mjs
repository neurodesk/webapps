import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
await mkdir('web/vendor/calmar', { recursive: true });
await cp('../../packages/calmar/src', 'web/vendor/calmar/src', { recursive: true });
// The disconnectome engine (nii2tvx WebAssembly) for the knowledge-base report's
// tract-disconnection stage; the Disconnectome app shares the same package.
await mkdir('web/vendor/nii2tvx', { recursive: true });
await cp('../../packages/nii2tvx/src', 'web/vendor/nii2tvx/src', { recursive: true });
await cp('../../packages/nii2tvx/wasm', 'web/vendor/nii2tvx/wasm', { recursive: true });
// The disconnectome worker cannot resolve workspace imports through the page's import map.
const entry = 'web/vendor/nii2tvx/src/index.js';
const source = await readFile(entry, 'utf8');
const staged = source.replaceAll(
  "'@neurodesk/webapp-components/file-io/nifti'",
  "'../../../vendor/webapp-components/src/file-io/NiftiUtils.js'",
);
if (staged.includes('@neurodesk/')) throw new Error('Resolve remaining nii2tvx workspace imports for the disconnectome worker.');
if (!staged.includes('vendor/webapp-components/src/')) {
  throw new Error('Keep the vendored component path in nii2tvx so site assembly can redirect it to the shared runtime.');
}
await writeFile(entry, staged);
// Keep the nested-worker probe inside CALMaR's app-scoped wasm/ directory so
// GitHub Pages COI service-worker isolation covers it just like ORT's threads.
await mkdir('web/wasm', { recursive: true });
await cp('../../packages/components/src/worker/nested-worker-probe.js', 'web/wasm/nested-worker-probe.js');
