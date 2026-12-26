// Stage Greedy's single-threaded WASM worker runtime that src/worker.js starts by URL.
import { realpathSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const target = new URL("../public/lst-ai-runtime/greedy/", import.meta.url);
const greedyPkg = new URL("../../../packages/greedy/", import.meta.url);

export const FILES = {
  src: ["worker.js", "index.js"],
  "wasm-single": ["greedy_rs_wasm.js", "greedy_rs_wasm_bg.wasm"],
};

export async function copyRuntime() {
  await rm(target, { recursive: true, force: true });
  for (const [folder, files] of Object.entries(FILES)) {
    const to = new URL(`${folder}/`, target);
    await mkdir(to, { recursive: true });
    for (const file of files) {
      await cp(new URL(`${folder}/${file}`, greedyPkg), new URL(file, to));
    }
  }
  for (const file of ["LICENSE", "NOTICE"]) {
    await cp(new URL(file, greedyPkg), new URL(file, target));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await copyRuntime();
}
