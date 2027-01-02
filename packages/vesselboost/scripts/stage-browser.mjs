import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteStagedAppPackage } from '../../../scripts/lib/vendor-scientific-libs.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const appRoot = join(repoRoot, 'apps', 'vesselboost', 'web');
const destination = join(appRoot, 'vendor', 'vesselboost');
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(new URL('../src/', import.meta.url), join(destination, 'src'), {
  recursive: true,
  filter: (path) => !path.endsWith('/node.js'),
});
await rewriteStagedAppPackage({
  repoRoot,
  appRoot,
  destDir: join(destination, 'src'),
  extraSpecifiers: {
    '@neurodesk/webapp-components/worker': 'worker/index.js',
    '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
    '@neurodesk/webapp-components/volume': 'volume/index.js',
  },
});
await cp(
  new URL('../model.manifest.json', import.meta.url),
  join(destination, 'model.manifest.json'),
);
await cp(
  new URL('../preprocessing/', import.meta.url),
  join(appRoot, 'preprocessing-wasm'),
  { recursive: true },
);
console.log(`Staged shared VesselBoost pipeline: ${destination}`);
