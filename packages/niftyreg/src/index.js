// NiftyReg 1.5.69.6 (reg_aladin, reg_resample, reg_f3d) in single-threaded WebAssembly.
// Instantiates a fresh module per run so upstream C++ static/heap state cannot leak across calls.

function cleanupDir(FS, dir) {
  try {
    for (const name of FS.readdir(dir)) {
      if (name !== '.' && name !== '..') {
        FS.unlink(`${dir}/${name}`);
      }
    }
    FS.rmdir(dir);
  } catch {
    // Ignore cleanup errors after an abort.
  }
}

function readOptionalFile(FS, path) {
  try {
    return FS.readFile(path);
  } catch {
    return null;
  }
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(value);
}

function niftiFilename(base, bytes) {
  const isGz = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  return isGz ? `${base}.nii.gz` : `${base}.nii`;
}

/**
 * Parse a 4x4 whitespace-delimited NiftyReg RAS affine matrix text into a 16-element Float64Array (row-major).
 */
export function parseAffineText(text) {
  const nums = String(text ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
  if (nums.length !== 16 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid NiftyReg 4x4 affine text (found ${nums.length} numbers).`);
  }
  return Float64Array.from(nums);
}

/**
 * Format a 16-element row-major 4x4 matrix as NiftyReg RAS affine text.
 */
export function formatAffineText(matrix) {
  if (!matrix || matrix.length !== 16) {
    throw new Error('Expected a 16-element 4x4 matrix.');
  }
  const rows = [];
  for (let r = 0; r < 4; r++) {
    rows.push(
      [0, 1, 2, 3]
        .map((c) => Number(matrix[r * 4 + c]).toPrecision(10))
        .join(' '),
    );
  }
  return `${rows.join('\n')}\n`;
}

/**
 * Create a NiftyReg WASM runner.
 */
export async function createNiftyRegRunner({ createModule, wasmBinary, onLog = () => {} }) {
  let next = 0;

  async function withFreshModule(fn) {
    const module = await createModule({
      noInitialRun: true,
      wasmBinary,
      print: (line) => onLog(String(line)),
      printErr: (line) => onLog(String(line)),
    });
    let aborted = null;

    function invoke(command, args) {
      if (aborted) {
        throw new Error(`NiftyReg module aborted earlier (${aborted}).`);
      }
      const exitCode = globalThis.process?.exitCode;
      const stack = module.stackSave();
      let code;
      try {
        code = module.callMain([command, ...args]);
      } catch (error) {
        if (globalThis.process) {
          globalThis.process.exitCode = exitCode;
        }
        aborted = error instanceof Error ? error.message : `exception ${error}`;
        throw new Error(`NiftyReg ${command} aborted (${aborted}).`, { cause: error });
      } finally {
        if (!aborted) module.stackRestore(stack);
      }
      if (code !== 0) {
        throw new Error(`NiftyReg ${command} failed with exit code ${code}.`);
      }
    }

    const dir = `/niftyreg-${next++}`;
    module.FS.mkdir(dir);
    try {
      return fn(module, invoke, dir);
    } finally {
      if (!aborted) cleanupDir(module.FS, dir);
    }
  }

  return {
    /**
     * Run `reg_aladin -flo <floating> -ref <reference> -aff <aff> [-res <res>] [-rigOnly] [-nac]`.
     */
    async runAladin({
      floating,
      reference,
      rigidOnly = false,
      nac = false,
      returnResampled = false,
      extraArgs = [],
    }) {
      const floBytes = toBytes(floating);
      const refBytes = toBytes(reference);
      return withFreshModule((module, invoke, dir) => {
        const floPath = `${dir}/${niftiFilename('flo', floBytes)}`;
        const refPath = `${dir}/${niftiFilename('ref', refBytes)}`;
        const affPath = `${dir}/aff.txt`;
        const resPath = `${dir}/res.nii.gz`;
        module.FS.writeFile(floPath, floBytes);
        module.FS.writeFile(refPath, refBytes);
        const args = ['-flo', floPath, '-ref', refPath, '-aff', affPath, '-res', resPath];
        if (rigidOnly) args.push('-rigOnly');
        if (nac) args.push('-nac');
        if (extraArgs.length) args.push(...extraArgs);
        invoke('reg_aladin', args);
        const affBytes = readOptionalFile(module.FS, affPath);
        if (!affBytes) {
          throw new Error('reg_aladin completed without writing an affine matrix.');
        }
        const affineText = new TextDecoder().decode(affBytes);
        const resampled = returnResampled ? readOptionalFile(module.FS, resPath) : null;
        return {
          affineText,
          affine: parseAffineText(affineText),
          resampled,
        };
      });
    },

    /**
     * Run `reg_f3d -flo <floating> -ref <reference> -cpp <cpp> -res <res>`.
     */
    async runF3d({
      floating,
      reference,
      affineText = null,
      returnResampled = false,
      extraArgs = [],
    }) {
      const floBytes = toBytes(floating);
      const refBytes = toBytes(reference);
      return withFreshModule((module, invoke, dir) => {
        const floPath = `${dir}/${niftiFilename('flo', floBytes)}`;
        const refPath = `${dir}/${niftiFilename('ref', refBytes)}`;
        const cppPath = `${dir}/cpp.nii.gz`;
        const resPath = `${dir}/res.nii.gz`;
        module.FS.writeFile(floPath, floBytes);
        module.FS.writeFile(refPath, refBytes);
        const args = ['-flo', floPath, '-ref', refPath, '-cpp', cppPath, '-res', resPath];
        if (affineText != null) {
          const affPath = `${dir}/aff.txt`;
          module.FS.writeFile(affPath, new TextEncoder().encode(affineText));
          args.push('-aff', affPath);
        }
        if (extraArgs.length) args.push(...extraArgs);
        invoke('reg_f3d', args);
        const cpp = readOptionalFile(module.FS, cppPath);
        if (!cpp) {
          throw new Error('reg_f3d completed without writing a control point grid.');
        }
        const resampled = returnResampled ? readOptionalFile(module.FS, resPath) : null;
        return { cpp, resampled };
      });
    },

    /**
     * Run `reg_resample -flo <floating> -ref <reference> [-aff <aff> | -cpp <cpp>] -res <res> -inter <inter>`.
     */
    async runResample({
      floating,
      reference,
      affineText = null,
      cpp = null,
      interpolation = 3,
      extraArgs = [],
    }) {
      const floBytes = toBytes(floating);
      const refBytes = toBytes(reference);
      return withFreshModule((module, invoke, dir) => {
        const floPath = `${dir}/${niftiFilename('flo', floBytes)}`;
        const refPath = `${dir}/${niftiFilename('ref', refBytes)}`;
        const resPath = `${dir}/res.nii.gz`;
        module.FS.writeFile(floPath, floBytes);
        module.FS.writeFile(refPath, refBytes);
        const args = ['-flo', floPath, '-ref', refPath, '-res', resPath, '-inter', String(interpolation)];
        if (cpp != null) {
          const cppBytes = toBytes(cpp);
          const cppPath = `${dir}/${niftiFilename('cpp', cppBytes)}`;
          module.FS.writeFile(cppPath, cppBytes);
          args.push('-cpp', cppPath);
        } else if (affineText != null) {
          const affPath = `${dir}/aff.txt`;
          module.FS.writeFile(affPath, new TextEncoder().encode(affineText));
          args.push('-aff', affPath);
        }
        if (extraArgs.length) args.push(...extraArgs);
        invoke('reg_resample', args);
        const resampled = readOptionalFile(module.FS, resPath);
        if (!resampled) {
          throw new Error('reg_resample completed without writing an output image.');
        }
        return resampled;
      });
    },
  };
}
