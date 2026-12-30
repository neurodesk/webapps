import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { zipSync } from "fflate";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import {
  buildSubsetLabelVolume,
  computeCsdPeaksFromDwi,
  parseBvals,
  parseBvecs,
  parseNifti,
  runTractSegInference,
  sameNiftiGrid,
  validateTractSegOptions,
  writeNiftiGz,
} from "@neurodesk/tractseg";
import manifestJson from "../../../models/tractseg.manifest.json";

ort.env.wasm.wasmPaths = { wasm: ortWasmUrl, mjs: ortMjsUrl };
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(8, navigator.hardwareConcurrency || 1)
  : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

const assetByKey = Object.fromEntries((manifestJson.assets || []).map((a) => [a.key, a]));
let cachedSession = null;
let cachedSessionKey = null;
let activeController = null;
// Kept off-main-thread for interactive per-tract overlay rendering and ZIP export without holding binary4d on main thread
let retainedSegmentation = null;

async function fetchModelBytes(entry, signal) {
  const url = entry.url || `${manifestJson.base_url}${entry.filename}`;
  const maxAttempts = 4;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    try {
      const bytes = await fetchModel(
        {
          url,
          integrity: entry.sha256 ? { bytes: entry.bytes, sha256: entry.sha256 } : undefined,
        },
        {
          signal,
          retries: 2,
          onProgress: ({ fraction }) => {
            const pct = Math.round((fraction || 0) * 100);
            progress(0.02 + 0.08 * (fraction || 0), `Downloading ${entry.label || entry.filename} (${pct}%)…`);
          },
        },
      );
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      lastError = err;
      if (attempt < maxAttempts) {
        const delayMs = 1000 * 2 ** (attempt - 1);
        log(`Retry ${attempt}/${maxAttempts - 1} for ${entry.filename} in ${delayMs}ms (${err?.message || err})`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

async function releaseCachedSession() {
  if (!cachedSession) return;
  try {
    await cachedSession.session.release();
  } catch {
    // ignore release failure
  }
  cachedSession = null;
  cachedSessionKey = null;
}

async function createSessionForProviders(entry, modelBytes, providers, signal) {
  let session = null;
  let backendUsed = null;
  let lastErr = null;
  for (const ep of providers) {
    signal?.throwIfAborted();
    try {
      progress(0.12, `Initializing ONNX Runtime (${ep.toUpperCase()})…`);
      session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: [ep],
        graphOptimizationLevel: "all",
      });
      backendUsed = ep;
      log(`ONNX Runtime session initialized on ${ep.toUpperCase()}`);
      break;
    } catch (err) {
      lastErr = err;
      log(`ONNX backend ${ep} unavailable (${err?.message || err}); trying fallback…`);
    }
  }
  if (!session) {
    throw lastErr || new Error("Failed to initialize ONNX Runtime session.");
  }
  return { session, backendUsed };
}

async function getSession(task, requestedBackend, signal, { forceWasm = false } = {}) {
  const assetKey = task === "endings_segmentation" ? "model:endings" : "model:bundles";
  const entry = assetByKey[assetKey];
  if (!entry) throw new Error(`Missing model manifest entry for ${assetKey}`);

  const effectiveBackend = forceWasm ? "wasm" : requestedBackend;
  const cacheKey = `${assetKey}:${effectiveBackend}`;
  if (cachedSession && cachedSessionKey === cacheKey) {
    return { ...cachedSession, entry };
  }

  await releaseCachedSession();

  log(`Loading TractSeg model: ${entry.filename} (${(entry.bytes / 1e6).toFixed(1)} MB)`);
  const modelBytes = await fetchModelBytes(entry, signal);
  signal?.throwIfAborted();

  const tryProviders = [];
  const hasWebGpu = typeof navigator !== "undefined" && Boolean(navigator.gpu);
  if (effectiveBackend === "wasm") {
    tryProviders.push("wasm");
  } else {
    // Both "auto" and "webgpu" prefer WebGPU when available and fall back to WASM CPU
    if (hasWebGpu) tryProviders.push("webgpu");
    tryProviders.push("wasm");
  }

  const created = await createSessionForProviders(entry, modelBytes, tryProviders, signal);
  cachedSession = { ...created, modelBytes };
  cachedSessionKey = cacheKey;
  return { ...cachedSession, entry };
}

function computeMaskCentroidWorld(mask3d, dims, affine) {
  const [nx, ny, nz] = dims;
  const nxy = nx * ny;
  let sx = 0, sy = 0, sz = 0, count = 0;
  for (let i = 0; i < mask3d.length; i++) {
    if (mask3d[i] > 0) {
      const z = Math.floor(i / nxy);
      const rem = i - z * nxy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      sx += x;
      sy += y;
      sz += z;
      count++;
    }
  }
  if (!count) return null;
  const vx = sx / count;
  const vy = sy / count;
  const vz = sz / count;
  // Use native NIfTI affine coordinates directly to match NiiVue's matRAS / setCrosshairPos units
  return [
    affine[0][0] * vx + affine[0][1] * vy + affine[0][2] * vz + affine[0][3],
    affine[1][0] * vx + affine[1][1] * vy + affine[1][2] * vz + affine[1][3],
    affine[2][0] * vx + affine[2][1] * vy + affine[2][2] * vz + affine[2][3],
  ];
}

function collectTransferables(obj, seen = new Set()) {
  if (!obj || typeof obj !== "object") return [];
  if (ArrayBuffer.isView(obj)) {
    const buf = obj.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      return [buf];
    }
    return [];
  }
  const out = [];
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      out.push(...collectTransferables(val, seen));
    }
  }
  return out;
}

self.onmessage = async ({ data: job }) => {
  if (job?.type === "cancel") {
    activeController?.abort();
    return;
  }

  if (job?.type === "clearResult") {
    retainedSegmentation = null;
    return;
  }

  if (job?.type === "buildSubset") {
    try {
      if (!retainedSegmentation) throw new Error("No segmentation loaded in worker.");
      const { binary4d, dims, affine, xyztUnits, headerBytes } = retainedSegmentation;
      const subsetMask = buildSubsetLabelVolume(binary4d, dims, job.indices || []);
      const centroidMm = computeMaskCentroidWorld(subsetMask, dims, affine);
      const bytes = writeNiftiGz(subsetMask, [dims[0], dims[1], dims[2]], affine, {
        descrip: `TractSeg ${job.label || "subset"}`,
        sourceHeader: headerBytes,
        xyztUnits,
      });
      self.postMessage(
        { type: "subsetReady", requestId: job.requestId, label: job.label, bytes, centroidMm },
        [bytes.buffer],
      );
    } catch (error) {
      self.postMessage({
        type: "subsetError",
        requestId: job.requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (job?.type === "buildZip") {
    try {
      if (!retainedSegmentation) throw new Error("No segmentation loaded in worker.");
      const { binary4d, dims, affine, xyztUnits, names, bundleStats, headerBytes } = retainedSegmentation;
      const [nx, ny, nz] = dims;
      const nxyz = nx * ny * nz;
      const zipEntries = {};
      for (let c = 0; c < names.length; c++) {
        if (bundleStats[c].voxels === 0) continue;
        const mask3d = binary4d.subarray(c * nxyz, (c + 1) * nxyz);
        zipEntries[`${names[c]}.nii.gz`] = writeNiftiGz(mask3d, [nx, ny, nz], affine, {
          descrip: `TractSeg ${names[c]}`,
          sourceHeader: headerBytes,
          xyztUnits,
        });
      }
      const prefix = job.subjectPrefix || "subject";
      zipEntries[`${prefix}_tractseg_volumes.tsv`] = new TextEncoder().encode(job.tsvText || "");
      const zipped = zipSync(zipEntries, { level: 0 });
      self.postMessage(
        {
          type: "zipReady",
          requestId: job.requestId,
          filename: `${prefix}_tractseg_individual_tracts.zip`,
          bytes: zipped,
        },
        [zipped.buffer],
      );
    } catch (error) {
      self.postMessage({
        type: "zipError",
        requestId: job.requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  // Main segmentation run
  retainedSegmentation = null;
  activeController = new AbortController();
  const { signal } = activeController;
  const t0 = performance.now();

  try {
    const { mode, imageFile, bvalFile, bvecFile, maskFile, options } = job;
    const validatedOpts = validateTractSegOptions(options);

    let sessionInfo = await getSession(validatedOpts.task, options.backend, signal);
    signal.throwIfAborted();

    progress(0.14, "Decoding input NIfTI…");
    const imgBuf = await imageFile.arrayBuffer();
    signal.throwIfAborted();
    const parsed = parseNifti(new Uint8Array(imgBuf));

    let peaksData;
    let peaksDims;
    let computedPeaks = null;
    let csdMeta = null;
    let maskMeta = { source: mode === "dwi" ? "auto_b0" : "none", filename: null };

    if (mode === "dwi") {
      if (!bvalFile || !bvecFile) {
        throw new Error("Raw DWI mode requires matching .bval and .bvec files.");
      }
      const [bvalText, bvecText] = await Promise.all([bvalFile.text(), bvecFile.text()]);
      const bvals = parseBvals(bvalText);
      const bvecs = parseBvecs(bvecText, parsed.dims[3]);
      let brainMask = null;
      if (maskFile) {
        const maskRaw = new Uint8Array(await maskFile.arrayBuffer());
        signal.throwIfAborted();
        const maskParsed = parseNifti(maskRaw);
        if (maskParsed.dims[3] !== 1) {
          throw new Error(`Brain mask must be a single 3D volume (got ${maskParsed.dims.join("×")}).`);
        }
        if (!sameNiftiGrid(maskParsed.headerBytes, parsed.headerBytes)) {
          throw new Error("Brain mask is not on the same physical voxel grid (dimensions/affine) as the DWI volume.");
        }
        brainMask = new Uint8Array(maskParsed.dims[0] * maskParsed.dims[1] * maskParsed.dims[2]);
        let nonZero = 0;
        for (let i = 0; i < brainMask.length; i++) {
          if (maskParsed.data[i] > 0) {
            brainMask[i] = 1;
            nonZero++;
          }
        }
        if (nonZero === 0) {
          throw new Error("Brain mask is empty (contains no foreground voxels > 0).");
        }
        maskMeta = { source: "user", filename: maskFile.name };
      }

      log(`Estimating approximate browser CSD FOD peaks from raw DWI (${parsed.dims.join("×")})…`);
      const csd = computeCsdPeaksFromDwi({
        dwiData: parsed.data,
        dims: parsed.dims,
        affine: parsed.affine,
        bvals,
        bvecs,
        brainMask,
        signal,
        onProgress: ({ fraction, message }) => progress(0.15 + 0.25 * fraction, message),
      });
      peaksData = csd.peaks;
      peaksDims = csd.dims;
      computedPeaks = csd.peaks;
      csdMeta = csd.meta;
      log(
        `Browser CSD complete: lmax=${csd.meta.lmax}, b=${csd.meta.shellBValue} (${csd.meta.shellDirections} dirs), ${csd.meta.maskedVoxels} brain voxels`,
      );
    } else {
      peaksData = parsed.data;
      peaksDims = parsed.dims;
    }

    signal.throwIfAborted();
    const baseFrac = mode === "dwi" ? 0.4 : 0.15;
    const spanFrac = 0.88 - baseFrac;

    const runWithSession = async (curSession, backendUsed) => {
      const batchSize = backendUsed === "webgpu" ? 8 : 4;
      return runTractSegInference({
        peaksData,
        dims: peaksDims,
        affine: parsed.affine,
        xyztUnits: parsed.xyztUnits,
        session: curSession,
        Tensor: ort.Tensor,
        options: {
          ...validatedOpts,
          batchSize,
        },
        signal,
        onProgress: ({ fraction, message }) => progress(baseFrac + spanFrac * fraction, message),
      });
    };

    let result;
    try {
      result = await runWithSession(sessionInfo.session, sessionInfo.backendUsed);
    } catch (runErr) {
      if (runErr?.name === "AbortError" || signal.aborted) throw runErr;
      // Fallback to WASM if WebGPU failed during execution (e.g. first-inference GPU error)
      if (sessionInfo.backendUsed === "webgpu" && options.backend !== "wasm") {
        log(`WebGPU execution failed (${runErr?.message || runErr}); falling back to WASM CPU…`);
        sessionInfo = await getSession(validatedOpts.task, "wasm", signal, { forceWasm: true });
        signal.throwIfAborted();
        result = await runWithSession(sessionInfo.session, sessionInfo.backendUsed);
      } else {
        throw runErr;
      }
    }

    signal.throwIfAborted();
    progress(0.9, "Compressing NIfTI outputs…");

    const atlasBytes = writeNiftiGz(result.combinedLabels, [result.dims[0], result.dims[1], result.dims[2]], parsed.affine, {
      descrip: `TractSeg ${result.task} combined label atlas`,
      sourceHeader: parsed.headerBytes,
      xyztUnits: parsed.xyztUnits,
    });
    const seg4dBytes = writeNiftiGz(result.binary4d, result.dims, parsed.affine, {
      descrip: `TractSeg ${result.task} 4D binary masks (${result.names.length} classes)`,
      sourceHeader: parsed.headerBytes,
      xyztUnits: parsed.xyztUnits,
    });
    let probsBytes = null;
    if (result.probs4d) {
      progress(0.94, "Compressing 4D probability map…");
      probsBytes = writeNiftiGz(result.probs4d, result.dims, parsed.affine, {
        descrip: `TractSeg ${result.task} 4D probability map`,
        sourceHeader: parsed.headerBytes,
        xyztUnits: parsed.xyztUnits,
      });
      result.probs4d = null; // Release large float32 array immediately after packaging
    }
    let peaksBytes = null;
    if (computedPeaks) {
      peaksBytes = writeNiftiGz(computedPeaks, [result.dims[0], result.dims[1], result.dims[2], 9], parsed.affine, {
        descrip: "TractSeg approximate browser CSD FOD peaks (9 ch)",
        sourceHeader: parsed.headerBytes,
        xyztUnits: parsed.xyztUnits,
      });
      computedPeaks = null;
    }

    const atlasCentroidMm = computeMaskCentroidWorld(
      result.combinedLabels,
      result.dims,
      parsed.affine,
    );

    // Retain binary4d in worker for on-demand subset overlays & ZIP without duplicating on main thread
    retainedSegmentation = {
      binary4d: result.binary4d,
      dims: result.dims,
      affine: parsed.affine,
      xyztUnits: parsed.xyztUnits,
      spatialScaleMm: parsed.spatialScaleMm,
      names: result.names,
      bundleStats: result.bundleStats,
      headerBytes: parsed.headerBytes,
    };

    const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
    const backendLabel = sessionInfo.backendUsed.toUpperCase();
    log(
      `TractSeg finished in ${elapsedSeconds}s on ${backendLabel}: ${result.detectedCount}/${result.names.length} structures detected`,
    );

    const payload = {
      task: result.task,
      inputMode: mode,
      names: result.names,
      dims: result.dims,
      affine: parsed.affine,
      xyztUnits: parsed.xyztUnits,
      spatialScaleMm: parsed.spatialScaleMm,
      voxelVolMm3: result.voxelVolMm3,
      flipAxes: result.flipAxes,
      bbox: result.bbox,
      accumulatorMode: result.accumulatorMode,
      bundleStats: result.bundleStats,
      detectedCount: result.detectedCount,
      totalSegmentedVoxels: result.totalSegmentedVoxels,
      atlasCentroidMm,
      csdMeta,
      maskMeta,
      modelMeta: {
        id: sessionInfo.entry.id,
        filename: sessionInfo.entry.filename,
        sha256: sessionInfo.entry.sha256,
      },
      parameters: {
        outputType: validatedOpts.task,
        singleOrientation: validatedOpts.singleOrientation,
        threshold: validatedOpts.threshold,
        bundleSpecificPostprocessing: validatedOpts.bundleSpecificPostprocessing,
        postprocess: validatedOpts.postprocess,
        blobSizeThr: validatedOpts.blobSizeThr,
        returnProbs: validatedOpts.returnProbs,
        backendRequested: options.backend,
      },
      serialized: {
        atlasBytes,
        seg4dBytes,
        probsBytes,
        peaksBytes,
      },
      backendUsed: backendLabel,
      elapsedSeconds,
    };
    const transfer = collectTransferables(payload.serialized);
    self.postMessage({ type: "done", result: payload }, transfer);
  } catch (error) {
    if (error?.name === "AbortError" || signal.aborted) {
      self.postMessage({ type: "cancelled" });
      return;
    }
    self.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    activeController = null;
  }
};
