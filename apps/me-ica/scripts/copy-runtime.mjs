// Stage @niivue/meica's single-threaded WebAssembly build and @niivue/niimath's Emscripten module
// where the worker loads them. Only dist/single for @niivue/meica: the threaded build links
// Apache-2.0 wasm-bindgen-rayon and must not be deployed until its licensing is determined
// (meica-rs AGENTS.md), even from a local checkout that has it.
import { cp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const pub = new URL("../public/", import.meta.url);

const meicaDist = join(dirname(require.resolve("@niivue/meica/package.json")), "dist");
const meicaTarget = new URL("meica-wasm/", pub);
await rm(meicaTarget, { recursive: true, force: true });
await cp(join(meicaDist, "single"), new URL("single/", meicaTarget), { recursive: true });

const niimathDir = dirname(require.resolve("@niivue/niimath/niimath.js"));
const niimathTarget = new URL("niimath/", pub);
await rm(niimathTarget, { recursive: true, force: true });
await mkdir(niimathTarget, { recursive: true });
for (const file of ["niimath.js", "niimath.wasm"]) {
  await cp(join(niimathDir, file), new URL(file, niimathTarget));
}
