// Glue for ./degibbs.wasm (exes/dwi/degibbs-wasm): a plain C ABI, no wasm-bindgen.

/** MRtrix mrdegibbs defaults. */
export const DEFAULTS = Object.freeze({ nshifts: 20, minW: 1, maxW: 3, axes: [0, 1] });

/**
 * Counts non-finite (NaN or ±Infinity) voxels in `data` (per frame when `frames > 1`) and
 * replaces them with 0 in a clean copy so the 2D FFT cannot propagate a single NaN across an
 * entire slice. Refuses images with no finite voxels at all, reports 1-based `invalidFrames`
 * whose voxels are all non-finite, and returns `data` unchanged (zero copy) when every voxel is
 * already finite.
 */
export function sanitizeNonFinite(data, frames = 1) {
  const frameCount = Math.max(1, frames | 0);
  const frameSize = data.length / frameCount;
  let nonFiniteCount = 0;
  const invalidFrames = [];
  for (let f = 0; f < frameCount; f++) {
    const start = Math.floor(f * frameSize);
    const end = Math.floor((f + 1) * frameSize);
    let frameNonFinite = 0;
    for (let i = start; i < end; i++) {
      if (!Number.isFinite(data[i])) frameNonFinite++;
    }
    nonFiniteCount += frameNonFinite;
    if (end > start && frameNonFinite === end - start) invalidFrames.push(f + 1);
  }
  if (nonFiniteCount === 0) return { data, nonFiniteCount: 0, invalidFrames: [] };
  if (nonFiniteCount === data.length) {
    throw new Error("The image contains no finite voxels.");
  }
  const clean = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const value = data[i];
    clean[i] = Number.isFinite(value) ? value : 0;
  }
  return { data: clean, nonFiniteCount, invalidFrames };
}

/** Human-readable warning summarizing replaced non-finite voxels and any all-non-finite frames. */
export function formatNonFiniteWarning(nonFiniteCount, invalidFrames = [], { tense = "past" } = {}) {
  if (!nonFiniteCount) return "";
  const base = tense === "future"
    ? `${nonFiniteCount} non-finite voxel${nonFiniteCount === 1 ? "" : "s"} (will be treated as 0)`
    : `${nonFiniteCount} non-finite voxel${nonFiniteCount === 1 ? "" : "s"} treated as 0`;
  if (!invalidFrames.length) return base;
  const label = invalidFrames.length === 1 ? `frame ${invalidFrames[0]} has` : `frames ${invalidFrames.join(", ")} have`;
  const zeroText = tense === "future" ? "will be zero" : "are zero";
  return `${base}; ${label} no finite voxels and ${zeroText}`;
}

/** @param source a Response, a Promise of one, an ArrayBuffer/TypedArray or a WebAssembly.Module */
export async function loadDegibbs(source) {
  const wasm = await instantiate(await source);

  /**
   * Removes Gibbs ringing from every slice of `frames` volumes.
   * @param data Float32Array of dims[0] × dims[1] × dims[2] × frames values, first index fastest
   * @param options.axes the two in-plane axes among 0, 1 and 2
   * @returns {Float32Array} the corrected voxels, in the same order
   */
  function degibbs(data, dims, frames = 1, options = {}) {
    const { nshifts, minW, maxW, axes } = { ...DEFAULTS, ...options };
    const length = dims[0] * dims[1] * dims[2] * frames;
    if (data.length !== length) throw new Error(`Expected ${length} voxels, received ${data.length}.`);
    const { data: clean } = sanitizeNonFinite(data, frames);
    const bytes = length * 4;
    const input = wasm.alloc(bytes);
    const output = wasm.alloc(bytes);
    try {
      new Float32Array(wasm.memory.buffer, input, length).set(clean);
      const status = wasm.degibbs(input, dims[0], dims[1], dims[2], frames, axes[0], axes[1], nshifts, minW, maxW, output);
      if (status !== 0) throw new Error("Choose two different in-plane axes and minW below maxW.");
      return new Float32Array(wasm.memory.buffer, output, length).slice();
    } finally {
      wasm.dealloc(output, bytes);
      wasm.dealloc(input, bytes);
    }
  }

  return { degibbs };
}

/**
 * The in-plane axes for a BIDS SliceEncodingDirection (i, j or k, with an optional minus), as
 * mrdegibbs chooses them; [0, 1] when the sidecar has none.
 */
export function sliceAxes(sliceEncodingDirection) {
  const axis = { i: 0, j: 1, k: 2 }[String(sliceEncodingDirection ?? "k").replace("-", "")];
  if (axis === undefined) throw new Error(`Unknown SliceEncodingDirection ${sliceEncodingDirection}.`);
  return [0, 1, 2].filter((a) => a !== axis);
}

async function instantiate(source) {
  if (source instanceof WebAssembly.Module) return (await WebAssembly.instantiate(source, {})).exports;
  const bytes = typeof Response !== "undefined" && source instanceof Response ? await source.arrayBuffer() : source;
  return (await WebAssembly.instantiate(bytes, {})).instance.exports;
}
