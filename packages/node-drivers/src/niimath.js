// Runs one niimath command line over in-memory files (works in both Node and browser).
//
// Each call instantiates a fresh module, so no file or heap state leaks from
// one command into the next, and a runtime abort cannot poison later calls.
// The caller supplies the Emscripten factory (the default export of a
// niimath.js build) so a command line runs exactly the build its web app pins.

import { runEmscriptenMain } from './emscripten.js';

export class NiimathError extends Error {
  constructor(message, { code, log }) {
    super(message);
    this.name = 'NiimathError';
    this.code = code;
    this.log = log;
  }
}

/**
 * @param {(config: object) => Promise<object>} createModule default export of `niimath.js`
 * @param {string[]} args niimath argv without the program name; file names are relative to `/`
 * @param {{ inputs?: Record<string, Uint8Array>, outputs?: string[] }} [files]
 * @param {{ wasm?: string | URL, env?: Record<string, string> }} [options]
 * @returns {Promise<{ outputs: Record<string, Uint8Array>, log: string[] }>}
 */
export async function runNiimath(createModule, args, { inputs = {}, outputs = [] } = {}, { wasm, env } = {}) {
  const log = [];
  const module = await createModule({
    noInitialRun: true,
    thisProgram: 'niimath',
    print: (line) => log.push(line),
    printErr: (line) => log.push(line),
    ...(wasm ? { locateFile: (path, directory) => (path.endsWith('.wasm') ? String(wasm) : directory + path) } : {}),
    ...(env ? { preRun: [(mod) => Object.assign(mod.ENV, env)] } : {}),
  });
  for (const [name, bytes] of Object.entries(inputs)) {
    module.FS_createDataFile('/', name, bytes, true, true);
  }
  const code = runEmscriptenMain(module, args);
  if (code !== 0) {
    throw new NiimathError(`niimath ${args.join(' ')} exited with ${code}. ${log.join(' ')}`.trim(), { code, log });
  }
  const read = {};
  for (const name of outputs) {
    try {
      read[name] = module.FS_readFile(name);
    } catch {
      // niimath gzips NIfTI output unless told otherwise, so out.nii arrives as out.nii.gz.
      const hint = exists(module, `${name}.gz`) ? ` It wrote ${name}.gz; ask for that name.` : '';
      throw new NiimathError(`niimath ${args.join(' ')} wrote no ${name}.${hint} ${log.join(' ')}`.trim(), { code, log });
    }
  }
  return { outputs: read, log };
}

/**
 * Pipeline driver for niimath over a virtual `Files` store (`{ has, bytes, put }`),
 * supporting nested absolute/relative paths, `FSLOUTPUTTYPE` (including raw `.nii.zst`
 * intermediates) and automatic output harvesting. Used by `@neurodesk/pipeline-drivers`.
 */
export function createNiimathDriver(createModule) {
  const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
  const dirOf = (path) => (path.includes('/') ? parent(path) : '.');
  return async (argv, { files, fslOut }) => {
    const zst = fslOut === 'NIFTI_ZST';
    const real = (path) => (path.endsWith('.nii.zst') ? path.slice(0, -4) : path);
    const log = [];
    const mod = await createModule({
      noInitialRun: true,
      print: (line) => log.push(line),
      printErr: (line) => log.push(line),
      // libc copies ENV in its startup constructors, so it is set here, not before callMain.
      preRun: [(m) => Object.assign(m.ENV, { FSLOUTPUTTYPE: zst ? 'NIFTI' : (fslOut ?? 'NIFTI_GZ'), NIIMATH_GZ_LEVEL: '1' })],
    });
    const dirs = new Set();
    const staged = new Set();
    for (const arg of argv.slice(1)) {
      const path = arg.startsWith('@') ? arg.slice(1) : arg;
      if (!path.startsWith('/') && !files.has(path) && !/\.nii(\.gz|\.zst)?$/.test(path)) continue;
      const dir = dirOf(real(path));
      dirs.add(dir);
      if (dir !== '.') mod.FS.mkdirTree(dir);
      if (files.has(path)) {
        mod.FS.writeFile(real(path), await files.bytes(path));
        staged.add(real(path));
      }
    }
    const args = argv.slice(1).map((arg) => (arg.startsWith('@') ? `@${real(arg.slice(1))}` : real(arg)));
    const code = runEmscriptenMain(mod, args);
    if (code === 0) {
      for (const dir of dirs) {
        for (const name of mod.FS.readdir(dir)) {
          const path = dir === '.' ? name : `${dir}/${name}`;
          if (name === '.' || name === '..' || staged.has(path) || !mod.FS.isFile(mod.FS.stat(path).mode)) continue;
          files.put(zst && path.endsWith('.nii') ? `${path}.zst` : path, mod.FS.readFile(path));
        }
      }
    }
    return { code, stdout: log.join('\n'), stderr: '' };
  };
}

function exists(module, name) {
  try {
    module.FS_readFile(name);
    return true;
  } catch {
    return false;
  }
}
