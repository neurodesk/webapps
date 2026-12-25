// Glue for ./noddi.wasm (exes/dwi/noddi-wasm): a plain C ABI, no wasm-bindgen.
// Every typed-array view is taken again after an export call, because a call that grows the
// heap detaches the previous ArrayBuffer.

/** Maps that `dtiFit` returns, in the order the module writes them. */
export const DTI_MAPS = ['FA', 'MD', 'AD', 'RD', 'S0', 'V1x', 'V1y', 'V1z'];

const B0_THRESHOLD = 50;
const SHELL_TOLERANCE = 50;
const DTI_MAX_B = 1200;

/**
 * Clusters sorted non-zero b-values within `SHELL_TOLERANCE` (50 s/mm²) so jittered shells
 * centred on multiples of 50 (such as 745/750/755) form one shell instead of splitting at a
 * fixed 100 s/mm² rounding boundary.
 */
export function describeShells(bvals) {
  const b0 = [];
  const weighted = [];
  for (let i = 0; i < bvals.length; i++) {
    if (bvals[i] < B0_THRESHOLD) b0.push(i);
    else weighted.push({ index: i, b: bvals[i] });
  }
  weighted.sort((a, b) => a.b - b.b);
  const clusters = [];
  for (const item of weighted) {
    const last = clusters.at(-1);
    if (last && item.b - last.meanB <= SHELL_TOLERANCE) {
      last.indices.push(item.index);
      last.sumB += item.b;
      last.meanB = last.sumB / last.indices.length;
    } else {
      clusters.push({ indices: [item.index], sumB: item.b, meanB: item.b });
    }
  }
  const shells = clusters.map((c) => Math.round(c.meanB / 50) * 50);
  const shellCounts = clusters.map((c) => c.indices.length);
  const shellByVolume = new Array(bvals.length).fill(0);
  clusters.forEach((c, idx) => {
    for (const v of c.indices) shellByVolume[v] = shells[idx];
  });

  let dtiVolumes = [];
  let dtiError = null;
  if (!b0.length) {
    dtiError = `The tensor fit needs a b0 volume (b < ${B0_THRESHOLD} s/mm²). This data has none.`;
  } else if (!shells.length) {
    dtiError = 'The tensor fit needs diffusion-weighted volumes. This data has only b0.';
  } else {
    const lowest = shells[0];
    const maxB = lowest <= DTI_MAX_B ? DTI_MAX_B : lowest;
    dtiVolumes = Array.from({ length: bvals.length }, (_, i) => i)
      .filter((i) => bvals[i] < B0_THRESHOLD || shellByVolume[i] <= maxB);
    if (dtiVolumes.length - b0.length < 6) {
      const used = shells.filter((s) => s <= maxB).join(', ');
      dtiError = `The tensor fit needs six or more directions with b ≤ ${maxB} s/mm² (shells ${used}). This data has ${dtiVolumes.length - b0.length}.`;
      dtiVolumes = [];
    }
  }

  let noddiError = null;
  if (!b0.length) {
    noddiError = `NODDI needs a b0 volume (b < ${B0_THRESHOLD} s/mm²). This data has none.`;
  } else if (shells.length < 2) {
    noddiError = `NODDI needs two or more non-zero b-value shells. This data has one (${shells.join(', ')} s/mm²).`;
  }

  return { volumes: bvals.length, b0, shells, shellCounts, dtiVolumes, dtiError, noddiError };
}

/** @param source a Response, a Promise of one, an ArrayBuffer/TypedArray or a WebAssembly.Module */
export async function loadNoddi(source) {
  const wasm = await instantiate(await source);
  const text = () => {
    const ptr = wasm.text_ptr();
    return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, wasm.text_len()).slice());
  };

  /** Copies a typed array into module memory; returns its pointer and a function that frees it. */
  const copyIn = (values) => {
    const bytes = values.byteLength;
    const ptr = wasm.alloc(bytes);
    new Uint8Array(wasm.memory.buffer, ptr, bytes).set(new Uint8Array(values.buffer, values.byteOffset, bytes));
    return { ptr, free: () => wasm.dealloc(ptr, bytes) };
  };

  const gradientArrays = (bvals, bvecs) => {
    const n = bvals.length;
    if (bvecs.length !== 3 || bvecs.some((row) => row.length !== n)) {
      throw new Error('bvecs must be three rows (x, y, z) with one value per volume.');
    }
    const flat = new Float64Array(3 * n);
    for (let i = 0; i < n; i++) {
      flat[3 * i] = bvecs[0][i];
      flat[3 * i + 1] = bvecs[1][i];
      flat[3 * i + 2] = bvecs[2][i];
    }
    return { n, bvals: Float64Array.from(bvals), bvecs: flat };
  };

  /**
   * The gradient table rules: b0 volumes, shells, the tensor-fit volumes and why NODDI or the
   * tensor fit cannot run (null when they can).
   */
  function describe(bvals, bvecs) {
    const g = gradientArrays(bvals, bvecs);
    const b = copyIn(g.bvals);
    const v = copyIn(g.bvecs);
    try {
      if (wasm.describe(b.ptr, v.ptr, g.n) !== 0) throw new Error(text());
      JSON.parse(text());
      return describeShells(Array.from(g.bvals));
    } finally {
      b.free();
      v.free();
    }
  }

  /**
   * Fits the diffusion tensor to the b0 volumes and the shells up to b = 1200 s/mm² (else the
   * lowest shell).
   * @param data Float32Array, volume-major: data[volume * voxels + voxel]
   * @param options.mask Uint8Array with one value per voxel, or null to fit every voxel
   * @param options.weighted false for ordinary least squares only
   * @returns {Record<string, Float32Array>} one map per name in DTI_MAPS
   */
  function dtiFit(data, voxels, bvals, bvecs, { mask = null, weighted = true } = {}) {
    const g = gradientArrays(bvals, bvecs);
    if (data.length !== voxels * g.n) {
      throw new Error(`The image has ${data.length / voxels} volumes but the gradient table has ${g.n}.`);
    }
    if (mask && mask.length !== voxels) throw new Error('The mask is not on the image grid.');
    const parts = [copyIn(data), copyIn(g.bvals), copyIn(g.bvecs)];
    const m = mask ? copyIn(mask) : { ptr: 0, free: () => {} };
    const outBytes = DTI_MAPS.length * voxels * 4;
    const out = wasm.alloc(outBytes);
    try {
      const status = wasm.dti_fit(parts[0].ptr, voxels, g.n, parts[1].ptr, parts[2].ptr, m.ptr, weighted ? 1 : 0, out);
      if (status !== 0) throw new Error(text());
      const all = new Float32Array(wasm.memory.buffer, out, DTI_MAPS.length * voxels);
      return Object.fromEntries(DTI_MAPS.map((name, i) => [name, all.slice(i * voxels, (i + 1) * voxels)]));
    } finally {
      wasm.dealloc(out, outBytes);
      m.free();
      for (const part of parts) part.free();
    }
  }

  /**
   * Prepares a NODDI fit for one gradient table. Throws when NODDI cannot run on it
   * (fewer than two shells, no b0). For `method: 'amico'`, `directionFit` selects the tensor
   * fit used for the fibre direction (`'wls'` default matches AMICO 1.5.4; `'ols'` matches
   * dipy `fit_method='OLS'`).
   * @returns {{ fit: (data: Float32Array, voxels: number, mask?: Uint8Array|null) => Record<string, Float32Array>, free: () => void }}
   */
  function noddiModel(bvals, bvecs, { method = 'amico', directionFit = 'wls' } = {}) {
    if (!NODDI_METHODS.includes(method)) throw new Error('NODDI method is amico, dmipy or toolbox.');
    if (!AMICO_DIRECTION_FITS.includes(directionFit)) throw new Error('directionFit must be wls or ols.');
    const table = describe(bvals, bvecs);
    if (table.noddiError) throw new Error(table.noddiError);
    const prefix = method === 'amico' ? 'noddi' : method;
    const create = wasm[`${prefix}_new`];
    const fitModel = wasm[`${prefix}_fit`];
    const freeModel = wasm[`${prefix}_free`];
    const g = gradientArrays(bvals, bvecs);
    const b = copyIn(g.bvals);
    const v = copyIn(g.bvecs);
    let dict;
    try {
      dict = method === 'amico' && directionFit === 'ols'
        ? wasm.noddi_new_with_direction(b.ptr, v.ptr, g.n, 1)
        : create(b.ptr, v.ptr, g.n);
    } finally {
      b.free();
      v.free();
    }
    if (!dict) throw new Error(text());
    let diagnostics = null;

    /**
     * Fits a chunk of voxels. `data` is volume-major for these voxels only.
     * @returns one map per name in NODDI_MAPS
     */
    function fit(data, voxels, mask = null) {
      if (!dict) throw new Error('The NODDI model has been freed.');
      if (data.length !== voxels * g.n) {
        throw new Error(`The image has ${data.length / voxels} volumes but the gradient table has ${g.n}.`);
      }
      if (mask && mask.length !== voxels) throw new Error('The mask is not on the image grid.');
      if (method === 'dmipy') {
        for (let frame = 0; frame < g.n; frame++) {
          for (let voxel = 0; voxel < voxels; voxel++) {
            if (mask && !mask[voxel]) continue;
            if (!Number.isFinite(data[frame * voxels + voxel])) {
              throw new Error('dmipy signal must contain one finite value per measurement in selected voxels.');
            }
          }
        }
      }
      const d = copyIn(data);
      const m = mask ? copyIn(mask) : { ptr: 0, free: () => {} };
      const outBytes = NODDI_MAPS.length * voxels * 4;
      const out = wasm.alloc(outBytes);
      try {
        if (fitModel(dict, d.ptr, voxels, m.ptr, out) !== 0) throw new Error(text());
        diagnostics = method === 'amico' ? null : JSON.parse(text());
        const all = new Float32Array(wasm.memory.buffer, out, NODDI_MAPS.length * voxels);
        return Object.fromEntries(NODDI_MAPS.map((name, i) => [name, all.slice(i * voxels, (i + 1) * voxels)]));
      } finally {
        wasm.dealloc(out, outBytes);
        m.free();
        d.free();
      }
    }

    const free = () => {
      if (dict) {
        freeModel(dict);
        dict = 0;
      }
    };
    return { fit, free, get diagnostics() { return diagnostics; } };
  }

  return { describe, dtiFit, noddiModel };
}

/**
 * NODDI fits: AMICO (the default), the nonlinear dmipy port and the NODDI toolbox 1.05 port.
 * The two nonlinear fits report voxel diagnostics.
 */
export const NODDI_METHODS = Object.freeze(['amico', 'dmipy', 'toolbox']);

/** Tensor fits AMICO can use for the voxel fibre direction. */
export const AMICO_DIRECTION_FITS = Object.freeze(['wls', 'ols']);

/** Maps that a NODDI model's `fit` returns, in the order the module writes them. */
export const NODDI_MAPS = ['ICVF', 'ISOVF', 'OD', 'dirx', 'diry', 'dirz'];

async function instantiate(source) {
  if (source instanceof WebAssembly.Module) return (await WebAssembly.instantiate(source, {})).exports;
  const bytes = typeof Response !== 'undefined' && source instanceof Response ? await source.arrayBuffer() : source;
  return (await WebAssembly.instantiate(bytes, {})).instance.exports;
}
