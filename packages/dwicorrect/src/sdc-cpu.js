// Pure CPU WebAssembly loader for staged sdc.wasm (PyHySCO reverse-PE field estimation).
const NO_GPU = Object.fromEntries(
  ['setup', 'eval', 'pcg', 'corrected'].map((name) => [
    name,
    () => {
      throw new Error('The CPU instance has no WebGPU solver.');
    },
  ]),
);

export function phaseEncoding(code) {
  const text = String(code ?? '');
  const axis = { i: 0, j: 1 }[text.replace(/-$/, '')];
  if (axis === undefined) throw new Error(`PhaseEncodingDirection must be i, i-, j or j-, not "${text}".`);
  return { axis, sign: text.endsWith('-') ? -1 : 1 };
}

export function isReversePair(first, second) {
  const a = phaseEncoding(first);
  const b = phaseEncoding(second);
  return a.axis === b.axis && a.sign !== b.sign;
}

export async function loadSdcCpu(bytes) {
  const module = await WebAssembly.compile(bytes);
  const wasm = (await WebAssembly.instantiate(module, { sdc_gpu: NO_GPU })).exports;
  function pyhysco(image1, image2, dims, voxel, options) {
    const { axis, sign } = phaseEncoding(options.phaseEncodingDirection);
    const length = dims[0] * dims[1] * dims[2];
    for (const image of [image1, image2]) {
      if (image.length !== length) throw new Error(`Expected ${length} voxels, received ${image.length}.`);
    }
    const trt = Number(options.totalReadoutTime);
    if (!(trt > 0)) throw new Error('TotalReadoutTime must be a positive number of seconds.');
    const byteLen = length * 8;
    const pointers = Array.from({ length: 5 }, () => wasm.alloc(byteLen));
    const [in1, in2, field, out1, out2] = pointers;
    try {
      new Float64Array(wasm.memory.buffer, in1, length).set(image1);
      new Float64Array(wasm.memory.buffer, in2, length).set(image2);
      const iterations = wasm.pyhysco(
        in1, in2, dims[0], dims[1], dims[2],
        voxel[0], voxel[1], voxel[2], axis, sign, trt,
        field, out1, out2,
      );
      if (iterations === 0) {
        throw new Error('PyHySCO refused the input: images need finite intensities, a nonzero range, positive voxel sizes and >= 3 voxels per axis.');
      }
      const read = (pointer) => new Float64Array(wasm.memory.buffer, pointer, length).slice();
      return { field: read(field), corrected1: read(out1), corrected2: read(out2), iterations };
    } finally {
      for (const pointer of pointers) wasm.dealloc(pointer, byteLen);
    }
  }
  return { pyhysco };
}
