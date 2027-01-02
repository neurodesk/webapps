import { cp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteStagedAppPackage } from '../../../scripts/lib/vendor-scientific-libs.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const appRoot = resolve('web');
const destination = join(appRoot, 'vendor', 'musclemap', 'src');
await rm(destination, { recursive: true, force: true });
await cp(join(repoRoot, 'packages', 'musclemap', 'src'), destination, {
  recursive: true,
  filter: (source) => !source.endsWith('/node.js'),
});
await rewriteStagedAppPackage({
  repoRoot,
  appRoot,
  destDir: destination,
  extraSpecifiers: {
    '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
    '@neurodesk/webapp-components/volume': 'volume/index.js',
  },
});
