// Stage the kernels that the BISON worker starts by URL (Vite never emits them): antsRegistration
// from packages/hmc-registration, DenoiseImage from packages/ants-denoise and Greedy's
// single-threaded build from packages/greedy. Each keeps its package layout (src/*.js beside
// ../wasm/ or ../wasm-single/), because each worker script imports its siblings and finds its
// pinned kernel relative to itself. The folder is gitignored.
import { realpathSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const target = new URL("../public/bison-runtime/", import.meta.url);
const packages = new URL("../../../packages/", import.meta.url);

export const KERNELS = {
  "hmc-registration": {
    src: ["worker.js", "index.js", "pin.js", "mat.js"],
    wasm: ["hmc-registration.mjs", "hmc-registration.wasm"],
  },
  "ants-denoise": {
    src: ["worker.js", "index.js", "pin.js", "nifti.js"],
    wasm: ["ants-denoise.mjs", "ants-denoise.wasm"],
  },
  greedy: {
    src: ["worker.js", "index.js"],
    "wasm-single": ["greedy_rs_wasm.js", "greedy_rs_wasm_bg.wasm"],
  },
};

// These module workers run outside Vite and cannot resolve workspace package names.
export async function stageKernelSources(name, to) {
  await mkdir(to, { recursive: true });
  const reader = "@neurodesk/webapp-components/file-io/nifti";
  for (const file of KERNELS[name].src) {
    const source = await readFile(new URL(`${name}/src/${file}`, packages), "utf8");
    const staged = source.replaceAll(`'${reader}'`, "'./NiftiUtils.js'").replaceAll(`"${reader}"`, '"./NiftiUtils.js"');
    if (staged !== source) {
      await cp(new URL(import.meta.resolve(reader)), new URL("NiftiUtils.js", to));
    }
    const unresolved = staged.match(/\b(?:from\s*|import\s*(?:\(\s*)?)["'](@neurodesk\/[^"']+)["']/);
    if (unresolved) throw new Error(`${name}/src/${file}: resolve ${unresolved[1]} before staging the BISON worker.`);
    await writeFile(new URL(file, to), staged);
  }
}

export async function copyRuntime() {
  await rm(target, { recursive: true, force: true });
  for (const [name, folders] of Object.entries(KERNELS)) {
    for (const [folder, files] of Object.entries(folders)) {
      const to = new URL(`${name}/${folder}/`, target);
      if (folder === "src") {
        await stageKernelSources(name, to);
        continue;
      }
      await mkdir(to, { recursive: true });
      for (const file of files) await cp(new URL(`${name}/${folder}/${file}`, packages), new URL(file, to));
    }
    for (const file of ["LICENSE", "NOTICE"]) await cp(new URL(`${name}/${file}`, packages), new URL(`${name}/${file}`, target));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await copyRuntime();
}
