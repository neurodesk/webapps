// Isomorphic Emscripten execution helpers (no Node built-ins; safe in browser and Node).
// - Preserves host `process.exitCode` when Emscripten's Node glue records `exit()` there.
// - Copies argv before `callMain` so Emscripten's `args.unshift(thisProgram)` never mutates caller arrays.
// - Optionally saves/restores the Emscripten stack (`stackSave`/`stackRestore`) and redirects
//   `console.log`/`console.error` synchronously around ITK-Wasm kernels without leaking redirection on trap.

/**
 * Invoke `module.callMain(args)` safely while preserving host `process.exitCode`,
 * optionally saving/restoring the Emscripten stack and forwarding console output.
 *
 * @param {object} module initialized Emscripten module with `callMain`
 * @param {string[]} [args] argv without the program name
 * @param {{
 *   saveStack?: boolean,
 *   redirectConsole?: ((line: string) => void) | null,
 *   rethrowExitStatus?: boolean,
 * }} [options]
 * @returns {number} exit code returned by `callMain` (or `error.status` for ExitStatus)
 */
export function runEmscriptenMain(
  module,
  args = [],
  { saveStack = false, redirectConsole = null, rethrowExitStatus = false } = {},
) {
  const host = globalThis.process;
  const hostExitCode = host?.exitCode;
  const hasStack = saveStack && typeof module.stackSave === 'function' && typeof module.stackRestore === 'function';
  const stack = hasStack ? module.stackSave() : null;
  const savedConsole = redirectConsole ? { log: console.log, error: console.error } : null;
  if (redirectConsole) {
    let forwarding = false;
    const forward = (...parts) => {
      // An onLog that writes to the console reaches the real console, not this function again.
      if (forwarding) return savedConsole.log(...parts);
      forwarding = true;
      try {
        redirectConsole(parts.join(' '));
      } finally {
        forwarding = false;
      }
    };
    console.log = forward;
    console.error = forward;
  }

  let code;
  let trap;
  let trapped = false;
  try {
    code = module.callMain([...args]);
  } catch (error) {
    if (!rethrowExitStatus && typeof error?.status === 'number') {
      code = error.status;
    } else {
      trap = error;
      trapped = true;
    }
  } finally {
    if (host) host.exitCode = hostExitCode;
    if (savedConsole) {
      console.log = savedConsole.log;
      console.error = savedConsole.error;
    }
  }

  if (hasStack) {
    try {
      module.stackRestore(stack);
    } catch (error) {
      // After a trap the kernel is lost anyway, and the trap's error is the one to report.
      if (!trapped) throw error;
    }
  }
  if (trapped) throw trap;
  return code;
}

/**
 * Recursively remove a directory inside an Emscripten MEMFS instance.
 * Swallows cleanup errors so teardown never masks a prior processing failure.
 */
export function rmTreeEmscripten(FS, dir) {
  try {
    for (const name of FS.readdir(dir)) {
      if (name === '.' || name === '..') continue;
      const full = dir === '/' ? `/${name}` : `${dir}/${name}`;
      const stat = FS.stat(full);
      if (FS.isDir(stat.mode)) {
        rmTreeEmscripten(FS, full);
      } else {
        FS.unlink(full);
      }
    }
    FS.rmdir(dir);
  } catch {
    // Ignore cleanup failures after an abort or missing files.
  }
}

function parentDir(path) {
  const index = path.lastIndexOf('/');
  if (index <= 0) return index === 0 ? '/' : '.';
  return path.slice(0, index);
}

/**
 * Instantiate a fresh Emscripten module, stage in-memory input files, invoke `callMain`,
 * and read named output files.
 *
 * @param {(config: object) => Promise<object>} createModule Emscripten module factory
 * @param {string[]} args argv without the program name
 * @param {{
 *   thisProgram?: string,
 *   wasmBinary?: Uint8Array | ArrayBuffer,
 *   locateFile?: (path: string, directory: string) => string,
 *   env?: Record<string, string>,
 *   preRun?: Array<(mod: object) => void>,
 *   inputs?: Record<string, Uint8Array>,
 *   outputs?: string[],
 *   print?: (line: string) => void,
 *   printErr?: (line: string) => void,
 *   saveStack?: boolean,
 *   redirectConsole?: ((line: string) => void) | null,
 *   rethrowExitStatus?: boolean,
 * }} [options]
 * @returns {Promise<{ code: number, outputs: Record<string, Uint8Array>, log: string[], module: object }>}
 */
export async function runEmscriptenModule(
  createModule,
  args = [],
  {
    thisProgram,
    wasmBinary,
    locateFile,
    env,
    preRun = [],
    inputs = {},
    outputs = [],
    print,
    printErr,
    saveStack = false,
    redirectConsole = null,
    rethrowExitStatus = false,
  } = {},
) {
  const log = [];
  const onPrint = print ?? ((line) => log.push(line));
  const onPrintErr = printErr ?? ((line) => log.push(line));
  const preRunHooks = [
    ...(env ? [(mod) => Object.assign(mod.ENV, env)] : []),
    ...preRun,
  ];
  const config = {
    noInitialRun: true,
    print: onPrint,
    printErr: onPrintErr,
    ...(thisProgram ? { thisProgram } : {}),
    ...(wasmBinary ? { wasmBinary } : {}),
    ...(locateFile ? { locateFile } : {}),
    ...(preRunHooks.length ? { preRun: preRunHooks } : {}),
  };
  const module = await createModule(config);
  for (const [path, bytes] of Object.entries(inputs)) {
    const dir = parentDir(path);
    if (dir !== '.' && dir !== '/' && typeof module.FS?.mkdirTree === 'function') {
      module.FS.mkdirTree(dir);
    }
    if (typeof module.FS?.writeFile === 'function') {
      module.FS.writeFile(path, bytes);
    } else if (typeof module.FS_createDataFile === 'function') {
      module.FS_createDataFile('/', path, bytes, true, true);
    } else {
      throw new Error('Emscripten module exposes neither FS.writeFile nor FS_createDataFile.');
    }
  }
  const code = runEmscriptenMain(module, args, { saveStack, redirectConsole, rethrowExitStatus });
  const read = {};
  if (code === 0) {
    for (const path of outputs) {
      read[path] = typeof module.FS?.readFile === 'function'
        ? module.FS.readFile(path)
        : module.FS_readFile(path);
    }
  }
  return { code, outputs: read, log, module };
}
