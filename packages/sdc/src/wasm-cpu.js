// Pure CPU WebAssembly loader for ./sdc.wasm (no browser/WebGPU imports, safe for Node CLIs).

// The CPU instance never calls the sdc_gpu imports; a WebGPU run gets its own instance.
export const NO_GPU = Object.fromEntries(
  ['setup', 'eval', 'pcg', 'corrected'].map((name) => [
    name,
    () => {
      throw new Error('The CPU instance has no WebGPU solver.');
    },
  ]),
);

/**
 * The axis (0 for i, 1 for j) and sign of a BIDS PhaseEncodingDirection. PyHySCO needs an
 * in-plane direction, so k is refused.
 */
export function phaseEncoding(code) {
  const text = String(code ?? '');
  const axis = { i: 0, j: 1 }[text.replace(/-$/, '')];
  if (axis === undefined) throw new Error(`PhaseEncodingDirection must be i, i-, j or j-, not "${text}".`);
  return { axis, sign: text.endsWith('-') ? -1 : 1 };
}

/** True when two BIDS PhaseEncodingDirection values are opposite directions on one axis. */
export function isReversePair(first, second) {
  const a = phaseEncoding(first);
  const b = phaseEncoding(second);
  return a.axis === b.axis && a.sign !== b.sign;
}

export async function compileSdcWasm(source) {
  if (source instanceof WebAssembly.Module) return source;
  const bytes = typeof Response !== 'undefined' && source instanceof Response ? await source.arrayBuffer() : source;
  return WebAssembly.compile(bytes);
}

/** Copies the inputs in, runs `entry` (sync or a promise) and copies the outputs out. */
export function callSdcWasm(wasm, entry, image1, image2, dims, voxel, options) {
  const { axis, sign } = phaseEncoding(options.phaseEncodingDirection);
  const length = dims[0] * dims[1] * dims[2];
  for (const image of [image1, image2]) {
    if (image.length !== length) throw new Error(`Expected ${length} voxels, received ${image.length}.`);
  }
  const trt = Number(options.totalReadoutTime);
  if (!(trt > 0)) throw new Error('TotalReadoutTime must be a positive number of seconds.');
  const bytes = length * 8;
  const pointers = Array.from({ length: 5 }, () => wasm.alloc(bytes));
  const [in1, in2, field, out1, out2] = pointers;
  const free = () => {
    for (const pointer of pointers) wasm.dealloc(pointer, bytes);
  };
  const finish = (iterations) => {
    if (iterations === 0) {
      throw new Error('PyHySCO refused the input: images need finite intensities, a nonzero common intensity range, positive voxel sizes and at least 3 voxels per axis.');
    }
    const read = (pointer) => new Float64Array(wasm.memory.buffer, pointer, length).slice();
    return { field: read(field), corrected1: read(out1), corrected2: read(out2), iterations };
  };
  let result;
  try {
    new Float64Array(wasm.memory.buffer, in1, length).set(image1);
    new Float64Array(wasm.memory.buffer, in2, length).set(image2);
    result = entry(in1, in2, dims[0], dims[1], dims[2], voxel[0], voxel[1], voxel[2], axis, sign, trt, field, out1, out2);
  } catch (error) {
    free();
    throw error;
  }
  if (!(result instanceof Promise)) {
    try {
      return finish(result);
    } finally {
      free();
    }
  }
  return result.then(finish).finally(free);
}

/** Load the CPU-only PyHySCO WebAssembly instance (Node/CLI safe). */
export async function loadSdcCpu(source) {
  const module = await compileSdcWasm(await source);
  const wasm = (await WebAssembly.instantiate(module, { sdc_gpu: NO_GPU })).exports;
  function pyhysco(image1, image2, dims, voxel, options) {
    return callSdcWasm(wasm, wasm.pyhysco, image1, image2, dims, voxel, options);
  }
  return { pyhysco };
}
