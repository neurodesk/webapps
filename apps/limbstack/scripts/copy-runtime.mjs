// Stages Shoreline WASM (single + threaded) and single-threaded Greedy WASM in public/
// so worker URL imports work identically in dev, preview, and deployed static builds.
import { cp, mkdir, rm } from "node:fs/promises";

const copies = [
  [new URL("../../../packages/shoreline/wasm/", import.meta.url), new URL("../public/shoreline-wasm/", import.meta.url)],
  [new URL("../../../packages/greedy/wasm-single/", import.meta.url), new URL("../public/greedy-wasm/", import.meta.url)],
];

for (const [source, target] of copies) {
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true });
}
