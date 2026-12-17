// Builds the two WebAssembly modules of exes/dwi/pepolar-wasm into wasm/ (gitignored):
// wasm/threads (atomics and wasm-bindgen-rayon, for cross-origin isolated pages) and
// wasm/single (one thread, for any page and Node tests). Both use the pinned nightly and wasm-pack.
import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isWasmFresh, STAMP_DIR, writeWasmStamp } from "../../../scripts/lib/wasm-build-stamp.mjs";

export const WASM_SPEC = Object.freeze({
  id: "pepolar",
  inputs: [
    "exes/dwi/Cargo.toml",
    "exes/dwi/Cargo.lock",
    "exes/dwi/pepolar-wasm",
    "exes/dwi/pepolar",
    "exes/dwi/pe-field",
    "exes/dwi/shoreline/src/nifti.rs",
    "exes/dwi/shoreline/src/rigid.rs",
    "packages/pepolar/scripts/build-wasm.mjs",
  ],
  toolchain: "nightly-2025-11-15",
  useRustup: true,
  outputDirs: ["packages/pepolar/wasm"],
  requiredOutputs: [
    "packages/pepolar/wasm/threads/pepolar_wasm.js",
    "packages/pepolar/wasm/threads/pepolar_wasm_bg.wasm",
    "packages/pepolar/wasm/single/pepolar_wasm.js",
    "packages/pepolar/wasm/single/pepolar_wasm_bg.wasm",
  ],
  stampPath: `${STAMP_DIR}/pepolar.json`,
});

function main() {
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const crate = fileURLToPath(new URL("../../../exes/dwi/pepolar-wasm", import.meta.url));
  const output = fileURLToPath(new URL("../wasm", import.meta.url));
  const lock = fileURLToPath(new URL("../.wasm-build.lock", import.meta.url));
  const toolchain = "nightly-2025-11-15";
  const memory = "-C link-arg=--max-memory=2147483648";
  const atomics = [
    "-C target-feature=+atomics,+bulk-memory",
    "-C link-arg=--shared-memory",
    memory,
    "-C link-arg=--import-memory",
    "-C link-arg=--export=__wasm_init_tls",
    "-C link-arg=--export=__tls_size",
    "-C link-arg=--export=__tls_align",
    "-C link-arg=--export=__tls_base",
  ].join(" ");

  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10 * 60 * 1000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let modified;
      try {
        modified = statSync(lock).mtimeMs;
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() - modified > 15 * 60 * 1000) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for another pepolar WebAssembly build.");
      Atomics.wait(wait, 0, 0, 250);
    }
  }

  function build(name, rustflags, cargoArgs) {
    execFileSync("rustup", [
      "run",
      toolchain,
      "wasm-pack",
      "build",
      crate,
      "--target",
      "web",
      "--release",
      "--out-dir",
      `${output}/${name}`,
      "--out-name",
      "pepolar_wasm",
      "--",
      ...cargoArgs,
    ], {
      cwd: packageRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: rustflags,
        CARGO_TARGET_DIR: fileURLToPath(new URL(`../../../exes/dwi/target/pepolar-wasm-${name}`, import.meta.url)),
      },
    });
    rmSync(`${output}/${name}/.gitignore`, { force: true });
  }

  try {
    const status = isWasmFresh(WASM_SPEC);
    if (status.fresh) {
      console.log(`Skipping pepolar WebAssembly build (${status.digest.slice(0, 12)} up to date).`);
    } else {
      build("single", memory, []);
      build("threads", atomics, ["--features", "threads", "-Z", "build-std=panic_abort,std"]);
      for (const file of globSync(`${output}/**/*.js`)) {
        const source = readFileSync(file, "utf8");
        writeFileSync(file, source.replaceAll("\r\n", "\n"));
      }
      writeWasmStamp(WASM_SPEC);
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
