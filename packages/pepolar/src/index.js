// Browser and Node wrapper of the clean-room pepolar WebAssembly modules (exes/dwi/pepolar-wasm):
// load the threaded module on cross-origin isolated pages and the single-threaded fallback
// elsewhere, then estimate the susceptibility field and head movement.

const bytes = (value) => (value instanceof Uint8Array ? value : new Uint8Array(value));

/** Most threads the browser worker uses. */
export const MAX_THREADS = 8;

/** File voxel-axis phase-encoding vectors for BIDS PhaseEncodingDirection. */
export const PE_VECTORS = Object.freeze({
  i: [1, 0, 0],
  "i-": [-1, 0, 0],
  j: [0, 1, 0],
  "j-": [0, -1, 0],
  k: [0, 0, 1],
  "k-": [0, 0, -1],
});

/** Unit vector in file voxel axes for a BIDS PhaseEncodingDirection. */
export function peVector(direction) {
  const vector = PE_VECTORS[direction];
  if (!vector) throw new Error(`PhaseEncodingDirection must be i, i-, j, j-, k or k-, not ${direction}.`);
  return vector;
}

/**
 * Builds the acquisition-parameters text (one line per volume, in file voxel axes):
 *   px py pz total_readout_time
 * A readout time of 0 marks an undistorted image, such as Synb0-DisCo's synthetic b0; at least one
 * series must be distorted (readout > 0).
 * @param series [{ direction, readout, volumes }]
 */
export function acqparamsText(series) {
  const lines = [];
  for (const { direction, readout, volumes } of series) {
    if (!(Number.isFinite(readout) && readout >= 0)) {
      throw new Error("pepolar needs a finite TotalReadoutTime of 0 s or more.");
    }
    if (!(Number.isInteger(volumes) && volumes > 0)) {
      throw new Error("Each series needs at least one volume.");
    }
    const line = `${peVector(direction).join(" ")} ${readout}`;
    for (let k = 0; k < volumes; k++) lines.push(line);
  }
  if (!series.some(({ readout }) => readout > 0)) {
    throw new Error("pepolar needs at least one series with a positive TotalReadoutTime.");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Thread count for the current browser environment: up to MAX_THREADS when cross-origin isolated,
 * otherwise 1 (single-threaded module).
 */
export function threadCount({
  isolated = globalThis.crossOriginIsolated === true,
  hardware = globalThis.navigator?.hardwareConcurrency,
} = {}) {
  if (!isolated || typeof SharedArrayBuffer === "undefined") return 1;
  return Math.max(1, Math.min(MAX_THREADS, Number.isInteger(hardware) ? hardware : 1));
}

/**
 * Loads either the threaded or single-threaded WebAssembly module and initializes the Rayon pool
 * when `threads > 1`. Falls back to `singleUrl` if threaded initialization fails.
 */
export async function loadPepolar({ threadsUrl, singleUrl, threads = threadCount() }) {
  if (threads > 1 && threadsUrl) {
    try {
      const api = await import(/* @vite-ignore */ threadsUrl);
      await api.default();
      await api.initThreadPool(threads);
      return { api, threads };
    } catch (error) {
      if (!singleUrl) throw error;
    }
  }
  const api = await import(/* @vite-ignore */ singleUrl);
  await api.default();
  return { api, threads: 1 };
}

/**
 * Runs clean-room B-spline PE-polar estimation on a 4D NIfTI-1 volume.
 * options (all optional): { schedule: "default" | "synb0" | "knots:fwhm:sampling:lambda:motion,...",
 *   knotSpacing, lambda, motion, fslAcqparams }, as the command line's --schedule, --knot-mm,
 *   --lambda, --no-motion and --fsl-acqparams.
 * Returns { field, fieldcoef, corrected, correctedMean, movpar }.
 */
export function runPepolar({
  api,
  image,
  acqparams,
  options = {},
  gzip = false,
  onLog = null,
}) {
  if (!api) throw new Error("pepolar WebAssembly is not initialized.");
  const optionsJson = typeof options === "string" ? options : JSON.stringify(options ?? {});
  const logger = typeof onLog === "function" ? onLog : () => {};
  const result = api.runPepolar(bytes(image), acqparams, optionsJson, Boolean(gzip), logger);
  try {
    return {
      field: result.field,
      fieldcoef: result.fieldcoef,
      corrected: result.corrected,
      correctedMean: result.correctedMean,
      movpar: result.movpar,
    };
  } finally {
    result.free();
  }
}
