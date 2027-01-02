// Stages the browser half of the package into the static SCT app, which has no
// bundler: web/vendor/spinalcordtoolbox/src/ (generated, git-ignored), with the
// workspace specifiers rewritten to the app's vendored webapp-components copy.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteStagedAppPackage } from '../../../scripts/lib/vendor-scientific-libs.mjs';

const BROWSER_SOURCES = ['segment.js', 'inference-pipeline.js', 'lesion-analysis.js', 'totalspineseg.js'];
// Spelled through `vendor/webapp-components/src` so the composite site's runtime
// rewrite (scripts/lib/runtime-assets.mjs) points them at its shared copy.
const EXTRA_SPECIFIERS = {
  '@neurodesk/webapp-components/worker': 'worker/index.js',
  '@neurodesk/webapp-components/file-io/nifti': 'file-io/NiftiUtils.js',
  '@neurodesk/webapp-components/volume': 'volume/index.js',
};

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const appRoot = join(repoRoot, 'apps', 'spinalcordtoolbox', 'web');
const destination = join(appRoot, 'vendor', 'spinalcordtoolbox', 'src');
await rm(join(appRoot, 'vendor', 'spinalcordtoolbox'), { recursive: true, force: true });
await mkdir(destination, { recursive: true });
for (const name of BROWSER_SOURCES) {
  const source = await readFile(new URL(`../src/${name}`, import.meta.url), 'utf8');
  await writeFile(join(destination, name), source);
}
await rewriteStagedAppPackage({ repoRoot, appRoot, destDir: destination, extraSpecifiers: EXTRA_SPECIFIERS });
for (const name of BROWSER_SOURCES) {
  const rewritten = await readFile(join(destination, name), 'utf8');
  if (/from ['"]@neurodesk\//.test(rewritten)) {
    throw new Error(`${name} imports a workspace package the browser cannot resolve`);
  }
}
console.log(`Staged shared SCT segmentation: ${destination}`);
