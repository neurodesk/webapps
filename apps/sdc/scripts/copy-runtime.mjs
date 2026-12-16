// Stage the ANTs N4 WebAssembly runtime (SyN-SDC's N4 worker imports it by URL at run time)
// and the clean-room pepolar WebAssembly modules (single and threaded, with Rayon worker helpers).
// Both public/n4/ and public/pepolar-wasm/ are gitignored.
import { cp, mkdir, rm } from "node:fs/promises";

const n4Source = new URL("../../../packages/n4/wasm/", import.meta.url);
const n4Target = new URL("../public/n4/", import.meta.url);

await rm(n4Target, { recursive: true, force: true });
await mkdir(n4Target, { recursive: true });
for (const name of ["n4-bias.mjs", "n4-bias.wasm"]) {
  await cp(new URL(name, n4Source), new URL(name, n4Target));
}

const pepolarSource = new URL("../../../packages/pepolar/wasm/", import.meta.url);
const pepolarTarget = new URL("../public/pepolar-wasm/", import.meta.url);

await rm(pepolarTarget, { recursive: true, force: true });
await mkdir(pepolarTarget, { recursive: true });
await cp(pepolarSource, pepolarTarget, { recursive: true }).catch((error) => {
  if (error.code === "ENOENT") {
    throw new Error("packages/pepolar/wasm is missing: run pnpm --filter @neurodesk/pepolar build:wasm.");
  }
  throw error;
});
for (const variant of ["single", "threads"]) {
  await rm(new URL(`${variant}/package.json`, pepolarTarget), { force: true });
}
