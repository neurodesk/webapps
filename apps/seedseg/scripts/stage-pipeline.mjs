import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteStagedAppPackage } from '../../../scripts/lib/vendor-scientific-libs.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const source = join(repoRoot, 'packages', 'seedseg');
const appRoot = fileURLToPath(new URL('../web', import.meta.url));
const destination = join(appRoot, 'vendor', 'seedseg');
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(join(source, 'src'), join(destination, 'src'), {
  recursive: true,
  filter: (path) => !path.endsWith('/node.js'),
});
await cp(join(source, 'model.manifest.json'), join(destination, 'model.manifest.json'));
await cp(join(source, 'browser-runtime.manifest.json'), join(destination, 'browser-runtime.manifest.json'));
await rewriteStagedAppPackage({
  repoRoot,
  appRoot,
  destDir: join(destination, 'src'),
  extraSpecifiers: {
    '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
    '@neurodesk/webapp-components/volume': 'volume/index.js',
  },
});

const dicompareSource = fileURLToPath(new URL('../../dicompare/public/', import.meta.url));
const dicompareDestination = join(appRoot, 'vendor', 'dicompare');
await mkdir(dicompareDestination, { recursive: true });
for (const name of ['DicompareController.js', 'dicompare-worker.js']) {
  await cp(join(dicompareSource, 'embed', name), join(dicompareDestination, name));
}
await cp(join(dicompareSource, 'schemas/SeedSeg_Prostate_T1w_v1.0.json'), join(dicompareDestination, 'SeedSeg_Prostate_T1w_v1.0.json'));
