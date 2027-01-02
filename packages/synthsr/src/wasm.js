// Glue for ./synthsr.wasm (see ../wasm/src/lib.rs): a plain C ABI, no wasm-bindgen.
// Every typed-array view is re-taken after any export call, because growing the wasm
// heap detaches the previous ArrayBuffer.

/** @param source a Response, a Promise of one, an ArrayBuffer/TypedArray or a WebAssembly.Module */
export async function loadSynthsr(source) {
  return bindSynthsr(await instantiate(await source));
}

function unsigned(exports) {
  return Object.fromEntries(Object.entries(exports).map(([name, value]) => [name,
    typeof value === 'function' ? (...args) => {
      const result = value(...args);
      return typeof result === 'number' ? result >>> 0 : result;
    } : value]));
}

/** Exported for tests, which can pass fake exports to test pointers past 2 GiB. */
export function bindSynthsr(exports) {
  const wasm = unsigned(exports);
  const u8 = () => new Uint8Array(wasm.memory.buffer);
  const text = (ptr, len) => new TextDecoder().decode(u8().subarray(ptr, ptr + len));
  const check = () => new Error(text(wasm.sr_error_ptr(), wasm.sr_error_len()) || 'SynthSR preprocessing failed.');
  const f32 = (ptr, len) => new Float32Array(wasm.memory.buffer, ptr, len).slice();
  const dims = (ptr) => Array.from(new Uint32Array(wasm.memory.buffer, ptr, 3));

  class Synthesizer {
    constructor(bytes, { ct = false } = {}) {
      const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const ptr = wasm.alloc(view.length);
      u8().set(view, ptr);
      this.sr = wasm.sr_new(ptr, view.length, ct ? 1 : 0);
      wasm.dealloc(ptr, view.length);
      if (!this.sr) throw check();
      this.padded = dims(wasm.sr_padded(this.sr));
      this.voxels = this.padded[0] * this.padded[1] * this.padded[2];
      const affine = Array.from(new Float64Array(wasm.memory.buffer, wasm.sr_affine(this.sr), 12));
      this.geometry = {
        inputShape: dims(wasm.sr_input_dims(this.sr)),
        paddedShape: this.padded,
        outputShape: dims(wasm.sr_output_dims(this.sr)),
        outputAffine: [0, 1, 2].map((r) => affine.slice(4 * r, 4 * r + 4)),
      };
    }

    input() {
      return f32(wasm.sr_input(this.sr), this.voxels);
    }

    flippedInput() {
      return f32(wasm.sr_flipped_input(this.sr), this.voxels);
    }

    /** Postprocess a padded prediction into NIfTI-1 bytes (optionally gzipped). */
    finish(prediction, { sharpen = true, gzip = false } = {}) {
      if (prediction.length !== this.voxels) {
        throw new Error(`Expected ${this.voxels} prediction voxels, got ${prediction.length}.`);
      }
      const scratch = wasm.sr_scratch(this.sr);
      new Float32Array(wasm.memory.buffer, scratch, prediction.length).set(prediction);
      const ptr = wasm.sr_finish(this.sr, sharpen ? 1 : 0, gzip ? 1 : 0);
      const buffer = u8().slice(ptr, ptr + wasm.sr_output_len(this.sr));
      return { buffer, geometry: this.geometry };
    }

    free() {
      if (this.sr) {
        wasm.sr_free(this.sr);
        this.sr = 0;
      }
    }
  }

  return { Synthesizer };
}

async function instantiate(source) {
  if (source instanceof WebAssembly.Module) return (await WebAssembly.instantiate(source, {})).exports;
  const bytes = typeof Response !== 'undefined' && source instanceof Response ? await source.arrayBuffer() : source;
  return (await WebAssembly.instantiate(bytes, {})).instance.exports;
}
