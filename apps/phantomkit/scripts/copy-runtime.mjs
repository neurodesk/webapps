// Stage the ANTs 2.6.2 WebAssembly kernel fetched by URL at run time.
// The output directory public/registration/ is gitignored.
import { cp, mkdir, rm } from 'node:fs/promises';

const publicRoot = new URL('../public/', import.meta.url);
const registrationSource = new URL('../../../packages/registration/wasm/', import.meta.url);
const registrationTarget = new URL('registration/', publicRoot);

await rm(registrationTarget, { recursive: true, force: true });
await mkdir(registrationTarget, { recursive: true });
for (const name of ['syncro-registration.mjs', 'syncro-registration.wasm']) {
  await cp(new URL(name, registrationSource), new URL(name, registrationTarget));
}
