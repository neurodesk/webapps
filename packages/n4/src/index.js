// ANTs N4BiasFieldCorrection in WebAssembly, and the DWI procedure of MRtrix
// `dwibiascorrect ants` (lib/mrtrix3/dwibiascorrect/ants.py, MPL-2.0) around it.

import { formatKernelError, prepareNiftiForItk } from "@neurodesk/registration/nifti";
import { decodeNiftiBuffer, isGzipped, isValidNifti1, parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";

export { epiReferenceArguments } from "./epi-reference.js";

/** MRtrix `dwibiascorrect ants` defaults: -s 4 -b [100,3] -c [1000,0.0]. */
export const DEFAULTS = Object.freeze({ shrink: 4, bspline: [100, 3], convergence: [1000, 0] });

/** The N4BiasFieldCorrection argv for one 3D image. */
export function n4Arguments({ input, weight, corrected, bias, shrink, bspline, convergence }) {
  const args = ["-d", "3", "-i", input];
  if (weight) args.push("-w", weight);
  args.push("-o", `[${corrected},${bias}]`, "-s", String(shrink), "-b", `[${bspline.join(",")}]`, "-c", `[${convergence[0]},${convergence[1].toFixed(1)}]`);
  return args;
}

const MAX_KERNEL_BYTES = 2 ** 31 - 1;
const TRAILING_PADDING_BYTES = 64 * 1024;

export async function inflateNifti(bytes, maxVolumeBytes = MAX_KERNEL_BYTES) {
  if (!isGzipped(bytes)) return new Uint8Array(bytes);
  // Only the 3D reference and weight enter the kernel. Bound a diffusion series
  // by its declared payload, allowing up to 64 KiB of trailing file padding.
  const header = await decodeNiftiBuffer(bytes, { maxBytes: 348 });
  if (!isValidNifti1(header)) throw new Error("Expected a NIfTI-1 image. Check the file or convert it first.");
  const { dims, nx, ny, nz, datatype, bitpix, voxOffset } = parseNiftiHeader(header);
  // Use the same stride as readNiftiFrames even if the redundant bitpix field is stale.
  // Keep the declared width for other types passed directly to ITK.
  const stride = { 2: 1, 4: 2, 8: 4, 16: 4, 64: 8, 256: 1, 512: 2, 768: 4 }[datatype] ?? bitpix / 8;
  const offset = Math.ceil(voxOffset);
  if (dims[0] < 1 || dims[0] > 7 || nx < 1 || ny < 1 || nz < 1 || ![1, 2, 4, 8].includes(stride)) {
    throw new Error("Invalid NIfTI dimensions or voxel size. Check the image header.");
  }
  let frames = 1;
  for (let d = 4; d <= dims[0]; d++) frames *= Math.max(1, dims[d]);
  const volumeBytes = nx * ny * nz * stride;
  const declaredBytes = offset + volumeBytes * frames;
  const paddedBytes = declaredBytes + TRAILING_PADDING_BYTES;
  if (offset < 348 || !Number.isSafeInteger(paddedBytes)) {
    throw new Error("Invalid NIfTI image size. Check the image header.");
  }
  if (offset + volumeBytes > maxVolumeBytes) {
    throw new Error(`A single NIfTI volume exceeds ${maxVolumeBytes} bytes. Crop the image first.`);
  }
  const maxBytes = frames === 1 ? Math.min(paddedBytes, maxVolumeBytes) : paddedBytes;
  // Read one extra byte to distinguish overflow from an exact fit with a valid gzip trailer.
  const decoded = await decodeNiftiBuffer(bytes, { maxBytes: maxBytes + 1 });
  if (decoded.byteLength > maxBytes) {
    throw new Error(`Decompressed NIfTI exceeds ${maxBytes} bytes. Check the image header and re-export the file.`);
  }
  if (decoded.byteLength < declaredBytes) throw new Error("NIfTI image data is truncated. Check the file.");
  return new Uint8Array(decoded);
}

const MAX_THREADS = 128;

function checkThreads(threads) {
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > MAX_THREADS) {
    throw new RangeError(`N4 threads must be an integer from 1 to ${MAX_THREADS}.`);
  }
  return threads;
}

/** buildArguments selects a correction profile; the default remains MRtrix dwibiascorrect. */
export async function createN4({ createModule, wasmBinary, onLog = () => {}, buildArguments = n4Arguments, threads = 1 }) {
  const threadCount = checkThreads(threads);
  const module = await createModule({
    noInitialRun: true,
    wasmBinary,
    pthreadPoolSize: threadCount > 1 ? threadCount : 0,
    preRun: [(mod) => {
      if (mod.ENV) mod.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS = String(threadCount);
    }],
    print: onLog,
    printErr: onLog,
  });
  if (typeof module.stackSave !== "function" || typeof module.stackRestore !== "function") {
    throw new Error("The N4 kernel does not export stackSave and stackRestore.");
  }
  async function kernelInput(bytes, label) {
    const decoded = await inflateNifti(bytes);
    if (decoded.byteLength > MAX_KERNEL_BYTES) throw new Error(`${label} exceeds the N4 kernel limit. Use a smaller 3D image.`);
    const result = prepareNiftiForItk(decoded, { label, sanitizeNonFinite: false });
    if (result.harmonized) onLog(`${label} qform was aligned to its sform for N4.`);
    if (result.shearedWithQform) onLog(result.notices[0]);
    return result.bytes;
  }
  let next = 0;
  let terminated = false;
  function terminateThreads() {
    try {
      module.PThread?.terminateAllThreads?.();
    } catch {
      // Ignore teardown errors after an abort.
    }
  }
  return {
    /**
     * Runs N4 on one 3D NIfTI image, with an optional weight (mask) image on the same grid.
     * @returns {Promise<{ corrected: Uint8Array, bias: Uint8Array }>} NIfTI bytes
     */
    async correct({ image, weight = null, ...options }) {
      if (terminated) throw new Error("The N4 kernel has been terminated; create a new instance.");
      const settings = { ...DEFAULTS, ...options };
      const imageBytes = await kernelInput(image, "The image");
      const weightBytes = weight ? await kernelInput(weight, "The weight image") : null;
      if (terminated) throw new Error("The N4 kernel has been terminated; create a new instance.");
      const dir = `/n4-${next++}`;
      module.FS.mkdir(dir);
      const paths = { input: `${dir}/in.nii`, weight: weight ? `${dir}/weight.nii` : null, corrected: `${dir}/corrected.nii`, bias: `${dir}/bias.nii` };
      try {
        module.FS.writeFile(paths.input, imageBytes);
        if (weightBytes) module.FS.writeFile(paths.weight, weightBytes);
        const stack = module.stackSave();
        let code;
        let trapped = false;
        let failure;
        try {
          code = module.callMain(buildArguments({ ...paths, ...settings }));
        } catch (error) {
          trapped = true;
          failure = formatKernelError(error, module, "N4 failed inside ITK. Check the image and weight grid and see the technical log.");
          if (threadCount > 1) {
            terminated = true;
            terminateThreads();
          }
        }
        try {
          module.stackRestore(stack);
        } catch (error) {
          if (!trapped) throw error;
        }
        if (trapped) throw failure;
        if (code !== 0) throw new Error(`N4 failed (exit ${code}). See the technical log.`);
        return { corrected: module.FS.readFile(paths.corrected), bias: module.FS.readFile(paths.bias) };
      } finally {
        for (const name of module.FS.readdir(dir)) if (name !== "." && name !== "..") module.FS.unlink(`${dir}/${name}`);
        module.FS.rmdir(dir);
      }
    },
    /** Terminates any pooled Emscripten pthread workers owned by this instance. */
    terminate() {
      if (terminated) return;
      terminated = true;
      terminateThreads();
    },
  };
}

/**
 * MRtrix's global rescaling of the N4 field: N4 can scale the image as a whole, so the field is
 * multiplied by (Σ corrected) / (Σ input) over the mask, which keeps the integral in the brain.
 */
export function rescaleBias(input, corrected, mask, bias) {
  let inputSum = 0;
  let outputSum = 0;
  for (let i = 0; i < input.length; i++) {
    if (!mask[i]) continue;
    inputSum += input[i];
    outputSum += corrected[i];
  }
  if (!(inputSum > 0) || !(outputSum > 0)) throw new Error("The mask holds no signal to correct.");
  const multiplier = outputSum / inputSum;
  return { bias: Float32Array.from(bias, (value) => value * multiplier), multiplier };
}

/** Divides every volume of a series (frame-major) by the bias field, voxel by voxel. */
export function divideVolumes(data, voxels, frames, bias) {
  const out = new Float32Array(voxels * frames);
  for (let f = 0; f < frames; f++) {
    const offset = f * voxels;
    for (let i = 0; i < voxels; i++) out[offset + i] = bias[i] !== 0 ? data[offset + i] / bias[i] : 0;
  }
  return out;
}
