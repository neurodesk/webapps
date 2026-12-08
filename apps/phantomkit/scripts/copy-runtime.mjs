// Stage the ANTs 2.6.2 registration and ANTs N4 WebAssembly runtimes fetched by URL at run time.
// The output directories public/registration/ and public/n4/ are gitignored.
import { cp, mkdir, rm } from 'node:fs/promises';

const publicRoot = new URL('../public/', import.meta.url);

async function stageDir(sourceUrl, targetUrl, files) {
  await rm(targetUrl, { recursive: true, force: true });
  await mkdir(targetUrl, { recursive: true });
  for (const name of files) {
    await cp(new URL(name, sourceUrl), new URL(name, targetUrl));
  }
}

await stageDir(
  new URL('../../../packages/registration/wasm/', import.meta.url),
  new URL('registration/', publicRoot),
  ['syncro-registration.mjs', 'syncro-registration.wasm'],
);

await stageDir(
  new URL('../../../packages/n4/wasm/', import.meta.url),
  new URL('n4/', publicRoot),
  ['n4-bias.mjs', 'n4-bias.wasm'],
);
