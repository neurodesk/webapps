// Browser and Node helpers around topup-rs (exes/topup), a Rust port of FSL topup.
// FSL licence: non-commercial use only (see LICENSE and NOTICE).

const bytes = (value) => (value instanceof Uint8Array ? value : new Uint8Array(value));

/** topup's phase-encoding vectors for BIDS PhaseEncodingDirection (voxel axes, as FSL's acqparams). */
export const PE_VECTORS = Object.freeze({ i: [1, 0, 0], "i-": [-1, 0, 0], j: [0, 1, 0], "j-": [0, -1, 0] });

/** The acqparams vector of a BIDS PhaseEncodingDirection. topup models phase encoding along i or j only. */
export function peVector(direction) {
  const vector = PE_VECTORS[direction];
  if (!vector) throw new Error(`topup needs phase encoding along i or j, not ${direction}.`);
  return vector;
}

/**
 * The text of topup's --datain: one line per volume, in the order of the 4D input.
 * @param series [{ direction, readout, volumes }] BIDS direction, TotalReadoutTime (s), volume count
 */
export function acqparamsText(series) {
  const lines = [];
  for (const { direction, readout, volumes } of series) {
    if (!(Number.isFinite(readout) && readout > 0)) throw new Error("topup needs a finite positive TotalReadoutTime.");
    if (!(Number.isInteger(volumes) && volumes > 0)) throw new Error("Each series needs at least one volume.");
    const line = `${peVector(direction).join(" ")} ${readout}`;
    for (let k = 0; k < volumes; k++) lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Voxels to add at the end of each axis so that every dimension is divisible by `multiple`
 * (b02b0.cnf subsamples by 2). FSL users usually drop a slice instead; padding keeps the input.
 */
export function evenPadding(dims, multiple = 2) {
  return dims.slice(0, 3).map((n) => (multiple - (n % multiple)) % multiple);
}

/**
 * Pad `frames` volumes of `dims` voxels (x fastest) by `pad` voxels at the end of each axis,
 * repeating the last slice, so the smoothing at the edge sees no artificial step.
 */
export function padVolumes(data, dims, frames, pad) {
  const [nx, ny, nz] = dims;
  const [mx, my, mz] = [nx + pad[0], ny + pad[1], nz + pad[2]];
  const out = new Float32Array(mx * my * mz * frames);
  for (let t = 0; t < frames; t++) {
    for (let z = 0; z < mz; z++) {
      const sz = Math.min(z, nz - 1);
      for (let y = 0; y < my; y++) {
        const sy = Math.min(y, ny - 1);
        const src = ((t * nz + sz) * ny + sy) * nx;
        const dst = ((t * mz + z) * my + y) * mx;
        for (let x = 0; x < mx; x++) out[dst + x] = data[src + Math.min(x, nx - 1)];
      }
    }
  }
  return out;
}

/** The inverse of padVolumes: the first `dims` voxels of each padded volume. */
export function cropVolumes(data, padded, dims, frames) {
  const [nx, ny, nz] = dims;
  const [mx, my, mz] = padded;
  const out = new Float32Array(nx * ny * nz * frames);
  for (let t = 0; t < frames; t++) {
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        const src = ((t * mz + z) * my + y) * mx;
        out.set(data.subarray(src, src + nx), ((t * nz + z) * ny + y) * nx);
      }
    }
  }
  return out;
}

/** Loads the threaded build (served unbundled, with its Rayon worker helper) and starts its pool. */
export async function loadTopup(moduleUrl, threads) {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
    throw new Error("topup needs cross-origin isolation for threaded WebAssembly.");
  }
  if (!Number.isInteger(threads) || threads < 1) throw new Error("The topup thread count must be a positive integer.");
  const api = await import(/* @vite-ignore */ moduleUrl);
  await api.default();
  await api.initThreadPool(threads);
  return api;
}

/**
 * Runs topup. `image` is a 4D NIfTI-1 (optionally gzipped) of the b0 volumes; `acqparams` its
 * --datain text; `config` a topup config's text (empty: the bundled b02b0.cnf); `overrides` extra
 * name=value options, one per line. Returns NIfTI bytes (gzipped when `gzip`) and the movpar text.
 */
export function runTopup({ api, image, acqparams, config = "", overrides = "", gzip = false, onLog = null }) {
  if (!api) throw new Error("topup WebAssembly is not initialized.");
  const result = api.runTopup(bytes(image), acqparams, config, overrides, gzip, onLog ?? undefined);
  try {
    return {
      fieldcoef: result.fieldcoef,
      field: result.field,
      corrected: result.corrected,
      correctedMean: result.correctedMean,
      movpar: result.movpar,
    };
  } finally {
    result.free();
  }
}
