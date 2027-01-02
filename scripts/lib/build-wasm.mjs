// Shared wasm-pack orchestration for Rust WebAssembly packages declared in
// `scripts/lib/wasm-specs.json` (greedy, syncro, fastprep, shoreline, pepolar).
// Centralizes directory locking, stamp freshness checks (`isWasmFresh` / `writeWasmStamp`),
// optional pinned nightly + atomics RUSTFLAGS, `.gitignore` cleanup, and LF normalization.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWasmFresh, writeWasmStamp } from './wasm-build-stamp.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SPECS_PATH = resolve(REPO_ROOT, 'scripts/lib/wasm-specs.json');

export function loadWasmSpec(id) {
  const specs = JSON.parse(readFileSync(SPECS_PATH, 'utf8'));
  const spec = specs[id];
  if (!spec) {
    throw new Error(`Unknown WASM spec "${id}" in scripts/lib/wasm-specs.json.`);
  }
  return Object.freeze(spec);
}

/** Standard shared-memory + atomics RUSTFLAGS for wasm-bindgen-rayon builds. */
export function atomicsRustflags(maxMemoryBytes) {
  return [
    '-C target-feature=+atomics,+bulk-memory',
    '-C link-arg=--shared-memory',
    `-C link-arg=--max-memory=${maxMemoryBytes}`,
    '-C link-arg=--import-memory',
    '-C link-arg=--export=__wasm_init_tls',
    '-C link-arg=--export=__tls_size',
    '-C link-arg=--export=__tls_align',
    '-C link-arg=--export=__tls_base',
  ].join(' ');
}

function acquireDirLock(lockPath, label, { staleMs = 15 * 60 * 1000, timeoutMs = 10 * 60 * 1000 } = {}) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockPath);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let modified;
      try {
        modified = statSync(lockPath).mtimeMs;
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() - modified > staleMs) {
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for another ${label} WebAssembly build.`);
      }
      Atomics.wait(wait, 0, 0, 250);
    }
  }
}

/**
 * Runs one or more `wasm-pack build` invocations guarded by a package-local directory lock
 * and `isWasmFresh` / `writeWasmStamp`.
 *
 * @param {{
 *   spec: object,
 *   label: string,
 *   packageRoot: string,
 *   outputRoot: string,
 *   lockPath?: string,
 *   toolchain?: string,
 *   normalizeJs?: boolean,
 *   builds: Array<{
 *     crateDir: string,
 *     outDir: string,
 *     outName?: string,
 *     noPack?: boolean,
 *     rustflags?: string,
 *     targetDir?: string,
 *     cargoArgs?: string[],
 *     removeGitignore?: boolean,
 *   }>,
 * }} config
 */
export function runWasmBuild(config) {
  const {
    spec,
    label,
    packageRoot,
    outputRoot,
    lockPath,
    toolchain,
    normalizeJs = false,
    builds,
  } = config;

  if (lockPath) {
    acquireDirLock(lockPath, label);
  }
  try {
    const status = isWasmFresh(spec);
    if (status.fresh) {
      console.log(`Skipping ${label} WebAssembly build (${status.digest.slice(0, 12)} up to date).`);
      return;
    }
    for (const build of builds) {
      const wasmPackArgs = [
        'build',
        build.crateDir,
        '--target',
        'web',
        '--release',
      ];
      if (build.noPack) wasmPackArgs.push('--no-pack');
      wasmPackArgs.push('--out-dir', build.outDir);
      if (build.outName) wasmPackArgs.push('--out-name', build.outName);
      if (build.cargoArgs?.length) {
        wasmPackArgs.push('--', ...build.cargoArgs);
      }

      const [command, args] = toolchain
        ? ['rustup', ['run', toolchain, 'wasm-pack', ...wasmPackArgs]]
        : ['wasm-pack', wasmPackArgs];

      const env = { ...process.env };
      if (build.rustflags) {
        env.CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS = build.rustflags;
      }
      if (build.targetDir) {
        env.CARGO_TARGET_DIR = build.targetDir;
      }

      execFileSync(command, args, {
        cwd: packageRoot,
        stdio: 'inherit',
        env,
      });

      if (build.removeGitignore) {
        rmSync(`${build.outDir}/.gitignore`, { force: true });
      }
    }

    if (normalizeJs) {
      for (const file of globSync(`${outputRoot}/**/*.js`)) {
        const source = readFileSync(file, 'utf8');
        writeFileSync(file, source.replaceAll('\r\n', '\n'));
      }
    }
    writeWasmStamp(spec);
  } finally {
    if (lockPath) {
      rmSync(lockPath, { recursive: true, force: true });
    }
  }
}

export function isMainModule(metaUrl) {
  return Boolean(
    process.argv[1]
    && existsSync(process.argv[1])
    && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl)),
  );
}
