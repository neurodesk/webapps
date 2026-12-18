// RegistrationEngine: drives histo2mri v0.2.0 in WebAssembly, Steps 1A-1D and the v5 export,
// optionally after cleaning a raw slide with cleanslide v0.2.0 (at most 20 µm per pixel).
//
//   const engine = await RegistrationEngine.create({ workers: 4 });
//   const run = engine.prepare(request);           // validates the request, starts nothing
//   const { progress, cancel, result } = run.start();
//   for await (const ev of progress) { ... }        // optional
//   const out = await result;  // { stage1..stage4, transformGrid (npz bytes), timings, memory, qc(), qcSheet(), check*() }
//
// A raw slide (`rawSlide` + `cleanslide` in the request, instead of histology + histologyMask) is
// streamed through a box average to the working resolution (floor(20 / pixel) raw pixels per
// side, or the native resolution from 20 µm up) and cleaned there; the transform grid then maps
// to the raw slide's pixels.
//
// Step 1B shards its shortlist scans over workers; Step 1D (curved-sheet refinement) runs on the
// main instance in bounded steps, so progress is reported and `cancel` takes effect between steps.
//
// The section's pixel size and mounting (SectionOrientation, SectionRotation, SectionFlip) cannot
// be recovered from the images, and a wrong flip registers onto the wrong side without any error.
// They are therefore required and never defaulted.

import { compileHmmModule, HmmWasm } from './wasm.js';
import { TiffSlideSource, throwIfAborted } from './slide-tile-source.js';
import { WorkerPool } from './worker-pool.js';

const ORIENTATIONS = new Set(['axial', 'coronal', 'sagittal']);
const PROFILES = new Set(['default', 'he-cblock']);
const yieldToEventLoop = () => new Promise((r) => setTimeout(r, 0));

function pairOrNull(v, name) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isInteger)) throw new TypeError(`${name} must be two integers or null`);
  return v;
}

/**
 * Labels the v5 transform grid records that the images do not carry. All optional; the crop
 * fields come from cleanslide's sidecar (Measurements.crop_origin_xy, .source_shape_hw).
 */
export function exportMetaOf(meta = {}) {
  if (typeof meta !== 'object' || meta === null) throw new TypeError('exportMeta must be an object');
  const str = (v, name) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new TypeError(`exportMeta.${name} must be a string`);
    return v;
  };
  return {
    subject_id: str(meta.subjectId, 'subjectId'),
    sample: str(meta.sample, 'sample'),
    stain: str(meta.stain, 'stain'),
    section_id: str(meta.sectionId, 'sectionId') || 'section',
    profile: '',
    histo_source: str(meta.histoSource, 'histoSource'),
    mri_source: str(meta.mriSource, 'mriSource'),
    crop_origin_xy: pairOrNull(meta.cropOriginXy, 'exportMeta.cropOriginXy'),
    source_shape_hw: pairOrNull(meta.sourceShapeHw, 'exportMeta.sourceShapeHw'),
  };
}
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** z shards of the slab: about `perWorker` per worker (same split as the native CLI). */
export function shardRanges(nz, workers, perWorker = 4) {
  const n = Math.min(Math.max(1, workers) * Math.max(1, perWorker), Math.max(1, nz));
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * nz) / n);
    const b = Math.floor(((i + 1) * nz) / n);
    if (b > a) out.push([a, b]);
  }
  return out;
}

/**
 * Check a run request; returns the normalised configuration or throws a TypeError/RangeError.
 * @param {object} request
 */
export function validateRequest(request) {
  if (!request || typeof request !== 'object') throw new TypeError('request must be an object');
  const { histology, histologyMask, rawSlide, mri, mriMask, pixelSizeUm, mounting } = request;
  if (rawSlide !== undefined && rawSlide !== null) {
    if (histology || histologyMask) throw new TypeError('give either rawSlide (cleaned here) or histology + histologyMask, not both');
    if (typeof rawSlide.readBandRgb !== 'function' || !(rawSlide.width > 0) || !(rawSlide.height > 0)) {
      throw new TypeError('rawSlide must be an RGB SlideTileSource (width, height, readBandRgb)');
    }
  } else {
    for (const [k, v] of [['histology', histology], ['histologyMask', histologyMask]]) {
      if (!v || typeof v.readBand !== 'function' || !(v.width > 0) || !(v.height > 0)) {
        throw new TypeError(`${k} must be a SlideTileSource (width, height, readBand)`);
      }
    }
    if (histology.width !== histologyMask.width || histology.height !== histologyMask.height) {
      throw new RangeError('histology and histologyMask differ in size');
    }
  }
  for (const [k, v] of [['mri', mri], ['mriMask', mriMask]]) {
    if (!(v instanceof Uint8Array || v instanceof ArrayBuffer)) throw new TypeError(`${k} must be the NIfTI file bytes (Uint8Array or ArrayBuffer)`);
  }
  if (!Array.isArray(pixelSizeUm) || pixelSizeUm.length !== 2 || !pixelSizeUm.every((v) => Number.isFinite(v) && v > 0)) {
    throw new TypeError('pixelSizeUm is required: [x, y] in micrometres per pixel (it is never defaulted)');
  }
  if (!mounting || typeof mounting !== 'object') {
    throw new TypeError('mounting is required: { orientation, rotationDeg, flip } (it is never defaulted)');
  }
  if (!ORIENTATIONS.has(mounting.orientation)) {
    throw new TypeError("mounting.orientation is required: 'axial', 'coronal' or 'sagittal'");
  }
  if (!Number.isFinite(mounting.rotationDeg)) throw new TypeError('mounting.rotationDeg is required (degrees, counter-clockwise)');
  if (typeof mounting.flip !== 'string' || !/^(x?y?)$/.test(mounting.flip)) {
    throw new TypeError("mounting.flip is required: '', 'x', 'y' or 'xy' (rotate, then flip, in the viewer frame)");
  }
  const rss = request.ransacSampleSize ?? 5;
  if (!Number.isInteger(rss) || rss < 3) throw new RangeError('ransacSampleSize must be an integer >= 3');
  const profile = request.profile ?? 'default';
  if (!PROFILES.has(profile)) throw new RangeError("profile must be 'default' or 'he-cblock'");
  if (request.stopAfter !== undefined && !['1C', '1D'].includes(request.stopAfter)) throw new RangeError("stopAfter must be '1C' or '1D'");
  exportMetaOf(request.exportMeta ?? {});
  const config = {
    pixel_size_um: pixelSizeUm.map(Number),
    mounting: { orientation: mounting.orientation, rotation_deg: mounting.rotationDeg, flip: mounting.flip },
    ransac_sample_size: rss,
    profile,
  };
  if (rawSlide) {
    if (Math.abs(pixelSizeUm[0] - pixelSizeUm[1]) > 1e-9 * Math.max(...pixelSizeUm)) {
      throw new RangeError(`cleanslide needs square pixels; the slide's pixel size is ${pixelSizeUm[0]} × ${pixelSizeUm[1]} µm`);
    }
    cleanslideOptions(request.cleanslide);
  }
  return config;
}

/**
 * cleanslide options of a raw-slide run: the background threshold (0-255, or 'auto' to estimate
 * it per section; cleanslide's default is 240) and the working-resolution cap in µm (20).
 */
export function cleanslideOptions(options = {}) {
  options ??= {};
  if (typeof options !== 'object' || options === null) throw new TypeError('cleanslide must be an object');
  const t = options.backgroundThreshold ?? 240;
  if (!(t === 'auto' || (Number.isInteger(t) && t >= 0 && t <= 255))) {
    throw new RangeError("cleanslide.backgroundThreshold must be an integer 0-255 or 'auto'");
  }
  const cap = options.maxWorkingUm ?? 20;
  if (!(Number.isFinite(cap) && cap > 0)) throw new RangeError('cleanslide.maxWorkingUm must be a positive number of micrometres');
  return { background_threshold: t, max_working_um: cap };
}

function channel() {
  const q = [];
  let wake = null;
  let closed = false;
  return {
    push(v) {
      q.push(v);
      wake?.();
      wake = null;
    },
    close() {
      closed = true;
      wake?.();
      wake = null;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (q.length) {
          yield q.shift();
          continue;
        }
        if (closed) return;
        await new Promise((r) => (wake = r));
      }
    },
  };
}

export class RegistrationEngine {
  /**
   * @param {{ wasm?: WebAssembly.Module|ArrayBuffer|Uint8Array|URL|string, workers?: number, workerFactory?: () => Promise<object> }} [options]
   */
  static async create(options = {}) {
    const e = new RegistrationEngine();
    e.module = await compileHmmModule(options.wasm);
    e.wasm = await HmmWasm.instantiate(e.module);
    e.workers = options.workers ?? 1;
    e.workerFactory = options.workerFactory;
    return e;
  }

  /** Open a TIFF (strips or tiles, none/Deflate) as a SlideTileSource decoded by this engine. */
  openTiff(byteSource, options) {
    return TiffSlideSource.open(byteSource, this.wasm, options);
  }

  version() {
    this.wasm.call('hmm_version');
    return this.wasm.outJson();
  }

  /**
   * Validate a request and return a run that has not started.
   * @param {object} request see validateRequest; optional `workers` (0 = scan on the main instance),
   *   `profile` ('default' | 'he-cblock', default 'default'), `exportMeta` (see exportMetaOf),
   *   `stopAfter` ('1C' skips Step 1D and the export), `refineStepIterations` (default 20);
   *   for a raw slide, `rawSlide` (RGB source), `cleanslide` (see cleanslideOptions) and
   *   `returnCleaned` (keep the cleaned grey and mask in the result)
   */
  prepare(request) {
    const config = validateRequest(request);
    const cleanslide = request.rawSlide ? cleanslideOptions(request.cleanslide) : null;
    const workers = request.workers ?? this.workers;
    if (!Number.isInteger(workers) || workers < 0) throw new RangeError('workers must be an integer >= 0');
    return new PreparedRun(this, request, config, workers, cleanslide);
  }
}

class PreparedRun {
  constructor(engine, request, config, workers, cleanslide) {
    this.engine = engine;
    this.request = request;
    this.config = config;
    this.workers = workers;
    this.cleanslide = cleanslide;
    this.started = false;
  }

  /** @returns {{ progress: AsyncIterable<object>, cancel: (reason?: any) => void, result: Promise<object> }} */
  start({ signal: outer, onProgress } = {}) {
    if (this.started) throw new Error('a prepared run can be started once');
    this.started = true;
    const ac = new AbortController();
    if (outer) {
      if (outer.aborted) ac.abort(outer.reason);
      else outer.addEventListener('abort', () => ac.abort(outer.reason), { once: true });
    }
    const progress = channel();
    const emit = (ev) => {
      progress.push(ev);
      onProgress?.(ev);
    };
    const result = this.#run(ac.signal, emit).finally(() => progress.close());
    return { progress, cancel: (reason) => ac.abort(reason), result };
  }

  async #run(signal, emit) {
    const { engine, request, config, workers } = this;
    const w = engine.wasm;
    const timings = {};
    const memory = { workers, mainWasmBytes: 0, workerWasmBytesMax: 0 };
    const h = w.x.hmm_new();
    let pool = null;
    let ok = false;
    const track = () => (memory.mainWasmBytes = Math.max(memory.mainWasmBytes, w.memoryBytes));
    try {
      w.callWith('hmm_configure', [w.json(config)], ([c]) => [h, c.ptr, c.len]);
      const band = request.bandRows ?? 64;
      let t;

      // ---- cleanslide (raw slide only): box average to the working resolution, clean there.
      let cleanslide = null;
      let cleaned = null;
      if (this.cleanslide) {
        t = now();
        emit({ type: 'stage', stage: 'cleanslide', state: 'start' });
        const raw = request.rawSlide;
        w.callWith('hmm_raw_begin', [w.json(this.cleanslide)], ([o]) => [h, raw.width, raw.height, o.ptr, o.len]);
        const plan = w.outJson();
        for (let y0 = 0; y0 < raw.height; y0 += band) {
          throwIfAborted(signal);
          const n = Math.min(band, raw.height - y0);
          const rows = await raw.readBandRgb(y0, n, { signal });
          w.callWith('hmm_raw_rows', [rows], ([r]) => [h, y0, n, r.ptr, r.len]);
          emit({ type: 'progress', stage: 'cleanslide', fraction: 0.9 * Math.min(1, (y0 + n) / raw.height) });
          track();
        }
        const tRead = now();
        throwIfAborted(signal);
        w.call('hmm_raw_clean', h);
        cleanslide = w.outJson();
        track();
        if (request.returnCleaned) {
          const [ch, cw] = cleanslide.clean_shape_hw;
          w.call('hmm_raw_output', h, 0);
          const clean = w.outBytes();
          w.call('hmm_raw_output', h, 1);
          cleaned = { width: cw, height: ch, clean, mask: w.outBytes() };
        }
        timings.cleanslide = (now() - t) / 1000;
        cleanslide.seconds = { read_and_box: (tRead - t) / 1000, clean: (now() - tRead) / 1000, total: timings.cleanslide };
        cleanslide.working_size = plan.working_size;
        emit({ type: 'progress', stage: 'cleanslide', fraction: 1 });
        emit({ type: 'stage', stage: 'cleanslide', state: 'done', seconds: timings.cleanslide, info: cleanslide });
      }

      // ---- Step 1A: load the MRI, stream the histology band by band.
      t = now();
      emit({ type: 'stage', stage: '1A', state: 'start' });
      const mriBytes = request.mri instanceof Uint8Array ? request.mri : new Uint8Array(request.mri);
      const mskBytes = request.mriMask instanceof Uint8Array ? request.mriMask : new Uint8Array(request.mriMask);
      w.callWith('hmm_load_mri', [mriBytes, mskBytes], ([a, b]) => [h, a.ptr, a.len, b.ptr, b.len]);
      const mriInfo = w.outJson();
      let heldMax = 0;
      if (this.cleanslide) {
        w.call('hmm_histo_from_clean', h);
        heldMax = w.x.hmm_histo_held_bytes(h);
        emit({ type: 'progress', stage: '1A', fraction: 1 });
        track();
      } else {
        const { histology, histologyMask } = request;
        w.call('hmm_histo_begin', h, histology.width, histology.height);
        for (let y0 = 0; y0 < histology.height; y0 += band) {
          throwIfAborted(signal);
          const n = Math.min(band, histology.height - y0);
          const rows = await histology.readBand(y0, n, { signal });
          w.callWith('hmm_histo_rows', [rows], ([r]) => [h, y0, n, r.ptr, r.len]);
          if (w.x.hmm_mask_rows_needed(h, y0, n) === 1) {
            const mrows = await histologyMask.readBand(y0, n, { signal });
            w.callWith('hmm_mask_rows', [mrows], ([r]) => [h, y0, n, r.ptr, r.len]);
          }
          heldMax = Math.max(heldMax, w.x.hmm_histo_held_bytes(h));
          emit({ type: 'progress', stage: '1A', fraction: Math.min(1, (y0 + n) / histology.height) });
          track();
        }
      }
      w.call('hmm_stage1', h);
      const stage1 = w.outJson();
      stage1.mri = mriInfo;
      stage1.histology_stream_peak_bytes = heldMax;
      track();
      timings['1A'] = (now() - t) / 1000;
      emit({ type: 'stage', stage: '1A', state: 'done', seconds: timings['1A'] });

      // ---- Step 1B: two shortlist passes (scale search, configuration search), sharded over z.
      throwIfAborted(signal);
      t = now();
      emit({ type: 'stage', stage: '1B', state: 'start' });
      const { nz, ny, nx } = stage1.slab;
      if (workers > 0) pool = await WorkerPool.create(engine.module, workers, engine.workerFactory, { signal });
      const scanSeconds = [];
      const pass = async (jobFn, jobId, label) => {
        throwIfAborted(signal);
        w.call(jobFn, h);
        const jobBytes = w.outBytes();
        const tp = now();
        if (!pool) {
          w.call('hmm_stage2_scan_local', h);
        } else {
          pool.setJob(jobId, jobBytes);
          const ranges = shardRanges(nz, workers, 4);
          const plane = ny * nx;
          const { parts } = await pool.runShards(
            jobId,
            ranges.length,
            (i) => {
              const [a, b] = ranges[i];
              // Re-read the slab pointers' views each time: module memory may have grown.
              const img = new Float32Array(w.x.memory.buffer, stage1.slab.image_ptr + a * plane * 4, (b - a) * plane).slice();
              const msk = new Uint8Array(w.x.memory.buffer, stage1.slab.mask_ptr + a * plane, (b - a) * plane).slice();
              return { z0: a, nz: b - a, ny, nx, image: img.buffer, mask: msk.buffer };
            },
            { signal, onShard: (d, n) => emit({ type: 'progress', stage: '1B', pass: label, fraction: d / n }) },
          );
          for (const p of parts) w.callWith('hmm_stage2_add_part', [new Uint8Array(p)], ([b]) => [h, b.ptr, b.len]);
          memory.workerWasmBytesMax = Math.max(memory.workerWasmBytesMax, pool.maxWasmBytes);
        }
        scanSeconds.push((now() - tp) / 1000);
        track();
      };
      await pass('hmm_stage2_scale_job', 1, 'scale');
      w.call('hmm_stage2_scale_finish', h);
      const scale = w.outJson();
      await pass('hmm_stage2_config_job', 2, 'config');
      pool?.terminate();
      pool = null;
      w.call('hmm_stage2_finish', h);
      const stage2 = { ...w.outJson(), scale_search: scale };
      track();
      timings['1B'] = (now() - t) / 1000;
      timings['1B_shortlist_scans'] = scanSeconds;
      emit({ type: 'stage', stage: '1B', state: 'done', seconds: timings['1B'] });

      // ---- Step 1C: ROI plane, canvas, G, robust TPS, initial sheet.
      throwIfAborted(signal);
      t = now();
      emit({ type: 'stage', stage: '1C', state: 'start' });
      w.call('hmm_stage3', h);
      const stage3 = w.outJson();
      track();
      timings['1C'] = (now() - t) / 1000;
      emit({ type: 'stage', stage: '1C', state: 'done', seconds: timings['1C'] });

      // ---- Step 1D: curved-sheet refinement (warm start, 12/24/32 control grids, fold fix).
      let stage4 = null;
      let transformGrid = null;
      if (request.stopAfter !== '1C') {
        t = now();
        emit({ type: 'stage', stage: '1D', state: 'start' });
        const stepIters = request.refineStepIterations ?? 20;
        let warm = 0;
        w.call('hmm_stage4_begin', h);
        let p = w.outJson();
        while (!p.done) {
          throwIfAborted(signal);
          const ts = now();
          if (!p.refinement) {
            w.call('hmm_stage4_step', h, 1); // the next call's warm start only
            warm += now() - ts;
          } else {
            w.call('hmm_stage4_step', h, stepIters);
          }
          p = w.outJson();
          track();
          const r = p.refinement;
          emit({
            type: 'progress', stage: '1D', fraction: p.iterations_max ? p.iterations_done / p.iterations_max : 1,
            call: p.call, nCalls: p.n_calls, level: r?.level, block: r?.block, iteration: r?.it, loss: r?.loss,
          });
          await yieldToEventLoop();
        }
        w.call('hmm_stage4_finish', h);
        stage4 = w.outJson();
        track();
        timings['1D'] = (now() - t) / 1000;
        timings['1D warm start'] = warm / 1000;
        timings['1D refinement'] = timings['1D'] - timings['1D warm start'];
        emit({ type: 'stage', stage: '1D', state: 'done', seconds: timings['1D'] });

        // ---- Export: the v5 transform grid.
        throwIfAborted(signal);
        t = now();
        w.callWith('hmm_export', [w.json(exportMetaOf(request.exportMeta ?? {}))], ([m]) => [h, m.ptr, m.len]);
        transformGrid = w.outBytes();
        track();
        timings.export = (now() - t) / 1000;
        emit({ type: 'stage', stage: 'export', state: 'done', seconds: timings.export, bytes: transformGrid.byteLength });
      }
      timings.total = ['cleanslide', '1A', '1B', '1C', '1D', 'export'].reduce((a, k) => a + (timings[k] ?? 0), 0);

      ok = true;
      let disposed = false;
      const assertAlive = () => {
        if (disposed) throw new Error('Registration result has been disposed.');
      };
      return {
        /** cleanslide's measurements and the way back to the raw slide (raw-slide runs), else null. */
        cleanslide,
        /** The cleaned grey and tissue mask at the working resolution (with `returnCleaned`). */
        cleaned,
        stage1,
        stage2,
        stage3,
        stage4,
        /** The `*_transform_grid.npz` (version 5) bytes, or null with stopAfter '1C'. */
        transformGrid,
        timings,
        memory,
        /** Arrays of the initial surface for QC figures. */
        qc() {
          assertAlive();
          w.call('hmm_stage3_qc', h);
          return w.outJson();
        },
        /** Arrays of the final sheet for QC figures (after Step 1D). */
        qcSheet() {
          assertAlive();
          w.call('hmm_stage4_qc', h);
          return w.outJson();
        },
        /** Parity gates of stage 1, 2 or 3 against container fixture bytes (.npz, .json). */
        check(stage, npzBytes, jsonBytes) {
          assertAlive();
          w.callWith('hmm_check', [npzBytes, jsonBytes], ([a, b]) => [h, stage, a.ptr, a.len, b.ptr, b.len]);
          track();
          return w.outJson();
        },
        /**
         * Stage 4 gates fed with the fixture's own refinement inputs: `mode` 1 = inputs and
         * iteration-0 gates 4(1)/4(2), 2 = full schedule and gate 4(3), 3 = both.
         * @param {{ stage3Npz, stage4Npz, stage4Json, stage5Npz, mode?: number, fdPerGrid?: number }} f
         */
        checkStage4Fixture(f) {
          assertAlive();
          const mode = f.mode ?? 3;
          const fd = f.fdPerGrid ?? 8;
          w.callWith('hmm_check4_fixture', [f.stage3Npz, f.stage4Npz, f.stage4Json, f.stage5Npz], ([a, b, c, d]) => [
            h, mode, fd, a.ptr, a.len, b.ptr, b.len, c.ptr, c.len, d.ptr, d.len,
          ]);
          track();
          return w.outJson();
        },
        /** Stage 4 gates of this run's Step 1D (end-to-end). */
        checkStage4(stage4Npz, stage4Json, stage5Npz) {
          assertAlive();
          w.callWith('hmm_check4', [stage4Npz, stage4Json, stage5Npz], ([a, b, c]) => [h, a.ptr, a.len, b.ptr, b.len, c.ptr, c.len]);
          track();
          return w.outJson();
        },
        /**
         * A raw-slide run's transform grid in the frame of its box-averaged slide (crop and shape
         * at the working resolution, as cleanslide + histo2mri on that slide record them), for
         * parity checks. The same as `transformGrid` for a clean-slide run.
         */
        transformGridWorkingFrame() {
          assertAlive();
          w.callWith('hmm_export_frame', [w.json(exportMetaOf(request.exportMeta ?? {}))], ([m]) => [h, m.ptr, m.len, 0]);
          track();
          return w.outBytes();
        },
        /** Stage 5 gates: this run's transform grid (or `got`) against a fixture's. */
        checkStage5(stage5Npz, got = transformGrid) {
          assertAlive();
          w.callWith('hmm_check5', [got, stage5Npz], ([a, b]) => [h, a.ptr, a.len, b.ptr, b.len]);
          track();
          return w.outJson();
        },
        dispose() {
          if (!disposed) w.x.hmm_free_engine(h);
          disposed = true;
        },
      };
    } finally {
      pool?.terminate();
      if (!ok) w.x.hmm_free_engine(h);
    }
  }
}
