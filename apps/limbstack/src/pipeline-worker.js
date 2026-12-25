import { gunzipSync, unzipSync, zipSync } from "fflate";
import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { loadDegibbs, sliceAxes } from "@neurodesk/degibbs";
import degibbsWasmUrl from "@neurodesk/degibbs/wasm?url";
import { correctVolumes } from "@neurodesk/degibbs/pool";
import { loadDwidenoise } from "@neurodesk/dwidenoise";
import dwidenoiseWasmUrl from "@neurodesk/dwidenoise/wasm?url";
import { loadSdc } from "@neurodesk/sdc";
import sdcWasmUrl from "@neurodesk/sdc/wasm?url";
import { fitsInMemory, loadShoreline, runShoreline, threadCount } from "@neurodesk/shoreline";
import { createMuscleMapPipeline } from "@neurodesk/musclemap";
import { MODELS_BY_ID } from "@neurodesk/musclemap/catalog";
import {
  buildBinaryRoiMask,
  classifyStudy,
  computeMeanB0,
  computeMuscleMetrics,
  extractMuscleRois,
  formatBval,
  formatBvec,
  formatMetricsTable,
  inferAnatomicalRegion,
  mat4Det3,
  normalizePathStem,
  normalizeStem,
  parseBval,
  parseBvec,
  parseGreedyMatrixToForwardRas,
  parseNiftiBuffer,
  parseSlicerTransform,
  reexpressBvecs,
  resampleVolumeToGrid,
  runLimbStackPipeline,
  trackMuscleFibers,
  voxelSpacingFromAffine,
  writeNiftiBuffer,
  writeTck,
  writeTrx,
  writeVtkPolyData,
} from "@neurodesk/limbstack";
import limbstackManifest from "../../../models/limbstack.manifest.json";

ort.env.wasm.wasmPaths = { wasm: ortWasmUrl, mjs: ortMjsUrl };
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(8, navigator.hardwareConcurrency || 1)
  : 1;

const BASE_URL = import.meta.env.BASE_URL || "/";
const MAX_ZIP_FILES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GiB safety budget
const log = (message, channel = "technical") => self.postMessage({ type: "log", message, channel });
const progress = (value, message) => self.postMessage({ type: "progress", value, message });

let degibbsPromise = null;
let gibbsPoolFailed = false;
let dwidenoisePromise = null;
let sdcPromise = null;
let shorelinePromise = null;
let greedyPromise = null;
let lastState = null;
let lastLabelScheme = "auto";

function getDegibbs() {
  degibbsPromise ??= loadDegibbs(fetch(degibbsWasmUrl));
  return degibbsPromise;
}

/** One volume is corrected on this thread, and so is a series if this browser cannot run workers inside this one. */
async function removeRinging(data, dims, frames, axes) {
  if (frames > 1 && !gibbsPoolFailed) {
    try {
      return await correctVolumes({ data, dims, frames, axes, startTimeoutMs: 10_000 });
    } catch (error) {
      gibbsPoolFailed = true;
      log(`Gibbs correction continues on one thread: ${error.message}`);
    }
  }
  const { degibbs } = await getDegibbs();
  return degibbs(data, dims, frames, { axes });
}

function getDwidenoise() {
  dwidenoisePromise ??= loadDwidenoise(fetch(dwidenoiseWasmUrl));
  return dwidenoisePromise;
}

function getSdc() {
  sdcPromise ??= loadSdc(fetch(sdcWasmUrl));
  return sdcPromise;
}

function getShoreline() {
  const base = new URL(`${BASE_URL}shoreline-wasm/`, self.location.origin);
  shorelinePromise ??= loadShoreline({
    threadsUrl: new URL("threads/shoreline_wasm.js", base).href,
    singleUrl: new URL("single/shoreline_wasm.js", base).href,
    threads: threadCount(),
  });
  return shorelinePromise;
}

async function getGreedy() {
  if (!greedyPromise) {
    greedyPromise = (async () => {
      const base = new URL(`${BASE_URL}greedy-wasm/`, self.location.origin);
      const jsUrl = new URL("greedy_rs_wasm.js", base).href;
      const wasmUrl = new URL("greedy_rs_wasm_bg.wasm", base).href;
      const [api, wasmResp] = await Promise.all([
        import(/* @vite-ignore */ jsUrl),
        fetch(wasmUrl),
      ]);
      if (!wasmResp.ok) throw new Error(`Failed to fetch Greedy WASM (${wasmResp.status}).`);
      const wasmBytes = await wasmResp.arrayBuffer();
      api.initSync({ module: wasmBytes });
      return api;
    })();
  }
  return greedyPromise;
}

function acqpRow(peDirection, readout, affine) {
  const detPos = affine ? mat4Det3(affine) > 0 : false;
  // FSL/Shoreline negates the x axis in acqp when det(affine) > 0 (neurological storage)
  const ix = detPos ? -1 : 1;
  const map = {
    i: `${ix} 0 0 ${readout}`,
    "i-": `${-ix} 0 0 ${readout}`,
    j: `0 1 0 ${readout}`,
    "j-": `0 -1 0 ${readout}`,
    k: `0 0 1 ${readout}`,
    "k-": `0 0 -1 ${readout}`,
  };
  return map[peDirection] ?? `0 -1 0 ${readout}`;
}

function areOppositePe(peA, peB) {
  const pairs = { "j-": "j", j: "j-", "i-": "i", i: "i-", "k-": "k", k: "k-" };
  return Boolean(peA && peB && pairs[peA] === peB);
}

function gridsMatch(volA, volB, tol = 1e-2) {
  if (volA.dims[0] !== volB.dims[0] || volA.dims[1] !== volB.dims[1] || volA.dims[2] !== volB.dims[2]) {
    return false;
  }
  return volA.affine.every((v, i) => Math.abs(v - volB.affine[i]) <= tol);
}

function createEngines() {
  return {
    async degibbs(dwiVol, onLog) {
      const corrected = await removeRinging(dwiVol.data, dwiVol.dims.slice(0, 3), dwiVol.dims[3] ?? 1, sliceAxes("k"));
      onLog("Applied mrdegibbs ringing removal", "technical");
      return { ...dwiVol, data: corrected };
    },

    async denoise(dwiVol, bvals, _bvecs, onLog) {
      const { denoiseChunks } = await getDwidenoise();
      const nvox = dwiVol.dims[0] * dwiVol.dims[1] * dwiVol.dims[2];
      const out = denoiseChunks(dwiVol.data, nvox, bvals);
      onLog("Applied Patch2Self DWI denoising", "technical");
      return { ...dwiVol, data: out };
    },

    async correctDwiPair({ stackIndex, ap, pa, mask, totalReadoutTime, log: onLog }) {
      let apCur = ap;
      let paCur = pa;
      const ref = apCur ?? paCur;
      if (!ref) return { ap: null, pa: null, applied: false };

      const [nx, ny, nz] = ref.volume.dims;
      const volSize = nx * ny * nz;

      // Validate gradient-to-frame counts before invoking native WASM solvers
      if (apCur && apCur.bval.length !== (apCur.volume.dims[3] ?? 1)) {
        throw new Error(`AP bval count (${apCur.bval.length}) does not match DWI frames (${apCur.volume.dims[3] ?? 1}).`);
      }
      if (paCur && paCur.bval.length !== (paCur.volume.dims[3] ?? 1)) {
        throw new Error(`PA bval count (${paCur.bval.length}) does not match DWI frames (${paCur.volume.dims[3] ?? 1}).`);
      }

      // If both polarities are present on slightly different grids, align PA onto AP's grid first
      if (apCur && paCur && !gridsMatch(apCur.volume, paCur.volume)) {
        const origPaAffine = new Float64Array(paCur.volume.affine);
        const apGrid = { dims: [nx, ny, nz], affine: new Float64Array(apCur.volume.affine) };
        paCur = {
          ...paCur,
          volume: resampleVolumeToGrid(paCur.volume, apGrid, { interpolation: "linear" }),
          bvec: reexpressBvecs(paCur.bvec, paCur.bval, origPaAffine, apGrid.affine),
        };
        onLog(`DTI Stack ${stackIndex}: resampled PA onto AP voxel grid before joint SDC/eddy`, "technical");
      }

      const nAp = apCur ? apCur.bval.length : 0;
      const nPa = paCur ? paCur.bval.length : 0;
      const totalFrames = nAp + nPa;

      if (!fitsInMemory({ voxels: volSize, volumes: totalFrames })) {
        throw new Error(`Stack ${stackIndex} exceeds Shoreline WASM memory budget.`);
      }

      const apReadout = apCur?.totalReadoutTime ?? totalReadoutTime ?? 0.044488;
      const paReadout = paCur?.totalReadoutTime ?? totalReadoutTime ?? 0.044488;

      // Step 1: PyHySCO reverse-PE susceptibility field in Hz when both AP and PA have opposite PE axes
      let fieldBytes = null;
      let warning = null;
      if (apCur && paCur) {
        const apPe = apCur.peDirection || "j-";
        const paPe = paCur.peDirection || "j";
        if (!areOppositePe(apPe, paPe)) {
          warning = `Skipping PyHySCO susceptibility field because PE directions (${apPe}, ${paPe}) are not opposite.`;
          onLog(`DTI Stack ${stackIndex}: ${warning}`, "analysis");
        } else {
          onLog(`DTI Stack ${stackIndex}: estimating reverse-PE susceptibility field (PyHySCO)`, "technical");
          const { estimate } = await getSdc();
          const b0Ap = computeMeanB0(apCur.volume, apCur.bval);
          const b0Pa = computeMeanB0(paCur.volume, paCur.bval);
          const spacing = voxelSpacingFromAffine(apCur.volume.affine);
          const sdcOut = await estimate(
            Float64Array.from(b0Ap.data),
            Float64Array.from(b0Pa.data),
            [nx, ny, nz],
            spacing,
            {
              phaseEncodingDirection: apPe,
              totalReadoutTime: apReadout,
              backend: "cpu",
            },
          );
          fieldBytes = writeNiftiBuffer({
            dims: [nx, ny, nz],
            affine: apCur.volume.affine,
            data: Float32Array.from(sdcOut.field),
            datatype: "float32",
            compress: false,
          });
          onLog(`DTI Stack ${stackIndex}: PyHySCO converged in ${sdcOut.iterations} iterations`, "technical");
        }
      }

      // Step 2: Shoreline joint AP+PA eddy/motion/susceptibility correction (preserving all PA directions!)
      const combinedData = new Float32Array(volSize * totalFrames);
      const combinedBvals = [];
      const combinedBvecs = [[], [], []];
      const indexEntries = [];
      const acqpLines = [];

      let frameCursor = 0;
      if (apCur) {
        acqpLines.push(acqpRow(apCur.peDirection || "j-", apReadout, ref.volume.affine));
        combinedData.set(apCur.volume.data, 0);
        combinedBvals.push(...apCur.bval);
        combinedBvecs[0].push(...apCur.bvec[0]);
        combinedBvecs[1].push(...apCur.bvec[1]);
        combinedBvecs[2].push(...apCur.bvec[2]);
        for (let i = 0; i < nAp; i++) indexEntries.push(acqpLines.length);
        frameCursor += nAp;
      }
      if (paCur) {
        acqpLines.push(acqpRow(paCur.peDirection || "j", paReadout, ref.volume.affine));
        combinedData.set(paCur.volume.data, frameCursor * volSize);
        combinedBvals.push(...paCur.bval);
        combinedBvecs[0].push(...paCur.bvec[0]);
        combinedBvecs[1].push(...paCur.bvec[1]);
        combinedBvecs[2].push(...paCur.bvec[2]);
        for (let i = 0; i < nPa; i++) indexEntries.push(acqpLines.length);
      }

      const dwiBytes = writeNiftiBuffer({
        dims: [nx, ny, nz, totalFrames],
        affine: ref.volume.affine,
        data: combinedData,
        datatype: "float32",
        compress: false,
      });
      const maskBytes = writeNiftiBuffer({
        dims: [nx, ny, nz],
        affine: ref.volume.affine,
        data: mask.data,
        datatype: "uint8",
        compress: false,
      });

      const enc = new TextEncoder();
      const files = {
        "dwi.nii": dwiBytes,
        "mask.nii": maskBytes,
        "dwi.bval": enc.encode(formatBval(combinedBvals)),
        "dwi.bvec": enc.encode(formatBvec(combinedBvecs)),
        "acqp.txt": enc.encode(`${acqpLines.join("\n")}\n`),
        "index.txt": enc.encode(`${indexEntries.join(" ")}\n`),
      };
      const args = [
        "--imain=dwi.nii",
        "--mask=mask.nii",
        "--index=index.txt",
        "--acqp=acqp.txt",
        "--bvecs=dwi.bvec",
        "--bvals=dwi.bval",
        "--slm=linear",
        "--repol",
        "--out=eddy",
      ];
      if (fieldBytes) {
        files["field.nii"] = fieldBytes;
        args.push("--field=field.nii");
      }

      const { api, threads } = await getShoreline();
      onLog(`DTI Stack ${stackIndex}: running Shoreline eddy/motion correction (${threads} thread${threads > 1 ? "s" : ""})`, "technical");
      const outFiles = runShoreline({
        api,
        files,
        args,
        onLog: (line) => onLog(`[shoreline] ${line}`, "technical"),
      });

      const corrBytes = outFiles["eddy.nii.gz"];
      if (!corrBytes) throw new Error("Shoreline produced no corrected DWI output.");
      const corrVol = parseNiftiBuffer(corrBytes);
      const corrFrames = corrVol.dims[3] ?? 1;
      if (corrFrames !== totalFrames) {
        throw new Error(`Shoreline output frame count (${corrFrames}) does not match input (${totalFrames}).`);
      }

      // Shoreline writes `{out}.rotated_bvecs` (never fall back silently to unrotated gradients!)
      const rotBvecBytes = outFiles["eddy.rotated_bvecs"];
      if (!rotBvecBytes) {
        throw new Error("Shoreline did not produce eddy.rotated_bvecs; refusing to pair corrected DWI with unrotated gradients.");
      }
      const rotBvecs = parseBvec(new TextDecoder().decode(rotBvecBytes), totalFrames);

      let outAp = null;
      let outPa = null;
      let cursor = 0;
      if (apCur) {
        outAp = {
          ...apCur,
          volume: {
            dims: [nx, ny, nz, nAp],
            affine: new Float64Array(corrVol.affine),
            data: corrVol.data.slice(cursor * volSize, (cursor + nAp) * volSize),
          },
          bvec: rotBvecs.map((row) => row.slice(cursor, cursor + nAp)),
        };
        cursor += nAp;
      }
      if (paCur) {
        outPa = {
          ...paCur,
          volume: {
            dims: [nx, ny, nz, nPa],
            affine: new Float64Array(corrVol.affine),
            data: corrVol.data.slice(cursor * volSize, (cursor + nPa) * volSize),
          },
          bvec: rotBvecs.map((row) => row.slice(cursor, cursor + nPa)),
        };
      }
      return {
        ap: outAp,
        pa: outPa,
        applied: true,
        engineLabel: fieldBytes ? "pyhysco+shoreline" : "shoreline",
        warning,
      };
    },

    async registerToFse({ fixedFse, movingVol, mode, log: onLog }) {
      const greedy = await getGreedy();
      const fixedGrid = { dims: fixedFse.dims.slice(0, 3), affine: fixedFse.affine };
      // Pre-align moving volume into fixedFse's voxel orientation/grid so opposite
      // RAS/LAS handedness (e.g. UTE RAS vs FSE LAS) never misleads Greedy's NMI optimizer.
      const movingAligned = resampleVolumeToGrid(movingVol, fixedGrid, { interpolation: "linear" });

      const fixedBytes = writeNiftiBuffer({
        dims: fixedGrid.dims,
        affine: fixedGrid.affine,
        data: fixedFse.data,
        datatype: "float32",
        compress: false,
      });
      const movingBytes = writeNiftiBuffer({
        dims: movingAligned.dims.slice(0, 3),
        affine: movingAligned.affine,
        data: movingAligned.data,
        datatype: "float32",
        compress: false,
      });

      // Use a 2-level pyramid (0x40x20) to avoid 4x coarsening of 30-slice 5 mm limb slabs
      const iterations = "0x40x20";
      const matrixText = mode === "affine"
        ? greedy.register_affine_masked_wasm(fixedBytes, movingBytes, null, "NMI", iterations, false, null)
        : greedy.register_rigid_masked_wasm(fixedBytes, movingBytes, null, "NMI", iterations, false, null);

      const forwardRas = parseGreedyMatrixToForwardRas(matrixText);
      const det = mat4Det3(forwardRas);
      // Measure displacement at slab physical center (not RAS origin)
      const cx = fixedGrid.affine[0] * (fixedGrid.dims[0] - 1) * 0.5 + fixedGrid.affine[1] * (fixedGrid.dims[1] - 1) * 0.5 + fixedGrid.affine[2] * (fixedGrid.dims[2] - 1) * 0.5 + fixedGrid.affine[3];
      const cy = fixedGrid.affine[4] * (fixedGrid.dims[0] - 1) * 0.5 + fixedGrid.affine[5] * (fixedGrid.dims[1] - 1) * 0.5 + fixedGrid.affine[6] * (fixedGrid.dims[2] - 1) * 0.5 + fixedGrid.affine[7];
      const cz = fixedGrid.affine[8] * (fixedGrid.dims[0] - 1) * 0.5 + fixedGrid.affine[9] * (fixedGrid.dims[1] - 1) * 0.5 + fixedGrid.affine[10] * (fixedGrid.dims[2] - 1) * 0.5 + fixedGrid.affine[11];
      const sx = forwardRas[0] * cx + forwardRas[1] * cy + forwardRas[2] * cz + forwardRas[3] - cx;
      const sy = forwardRas[4] * cx + forwardRas[5] * cy + forwardRas[6] * cz + forwardRas[7] - cy;
      const sz = forwardRas[8] * cx + forwardRas[9] * cy + forwardRas[10] * cz + forwardRas[11] - cz;
      const shiftMm = Math.hypot(sx, sy, sz);

      if (!Number.isFinite(det) || det < 0.7 || det > 1.4 || !Number.isFinite(shiftMm) || shiftMm > 35) {
        throw new Error(`Implausible registration fit (det=${det.toFixed(3)}, shift=${shiftMm.toFixed(1)} mm).`);
      }
      onLog(`Greedy ${mode} NMI registration complete (det=${det.toFixed(4)}, shift=${shiftMm.toFixed(2)} mm)`, "technical");
      return forwardRas;
    },

    async segmentMuscles({ fseVol, modelId, log: onLog }) {
      const manifestAsset = limbstackManifest.assets.find((a) => a.id === modelId);
      const catalogModel = MODELS_BY_ID[modelId];
      if (!manifestAsset || !catalogModel) {
        throw new Error(`Unknown MuscleMap model "${modelId}".`);
      }

      let useWebGPU = false;
      try {
        useWebGPU = Boolean(await globalThis.navigator?.gpu?.requestAdapter());
      } catch {
        useWebGPU = false;
      }
      onLog(`MuscleMap: loading ${catalogModel.name} (${useWebGPU ? "WebGPU" : "WASM"})`, "analysis");

      const fseNiftiBytes = writeNiftiBuffer({
        dims: fseVol.dims.slice(0, 3),
        affine: fseVol.affine,
        data: fseVol.data,
        datatype: "float32",
        compress: false,
      });

      let segBytes = null;
      const pipeline = createMuscleMapPipeline({
        Tensor: ort.Tensor,
        deviceMemory: globalThis.navigator?.deviceMemory || 4,
        createSession: (bytes) => ort.InferenceSession.create(bytes, {
          executionProviders: useWebGPU ? ["webgpu", "wasm"] : ["wasm"],
          graphOptimizationLevel: "all",
        }),
        loadModel: async (_asset, modelName, pBase, pSpan) => {
          const buf = await fetchModel(
            {
              url: manifestAsset.url,
              integrity: { bytes: manifestAsset.bytes, sha256: manifestAsset.sha256 },
            },
            {
              onProgress: ({ received, total }) => {
                const denom = total || manifestAsset.bytes;
                const frac = Math.min(1, received / denom);
                progress(
                  0.76 + frac * 0.06,
                  `Downloading ${modelName || catalogModel.name} (${(received / 1048576).toFixed(1)}/${(denom / 1048576).toFixed(0)} MB)…`,
                );
              },
            },
          );
          if (pBase !== undefined && pSpan !== undefined) {
            progress(0.82, `Running MuscleMap ${catalogModel.name}…`);
          }
          return buf;
        },
        decompress: (buffer) => gunzipSync(new Uint8Array(buffer)),
        events: {
          log: (m) => onLog(`[musclemap] ${m}`, "technical"),
          progress: (v, m) => progress(0.78 + Math.min(1, Math.max(0, v)) * 0.08, m || "Running MuscleMap…"),
          stageData: (stage, bytes) => {
            if (stage === "segmentation") segBytes = bytes;
          },
          detectedLabels: () => {},
          metrics: () => {},
        },
      });

      await pipeline.run({
        inputData: fseNiftiBytes.buffer,
        settings: {
          model: catalogModel,
          useWebGPU,
          overlap: catalogModel.preprocessing?.overlapDefault ?? 0.5,
          sourceChunkSize: 17,
          calculateMetrics: false,
        },
      });

      if (!segBytes) throw new Error("MuscleMap did not emit a segmentation volume.");
      const labelMapVolume = parseNiftiBuffer(new Uint8Array(segBytes));
      return {
        labelMapVolume,
        labelSpaceId: catalogModel.labelSpaceId,
      };
    },
  };
}

function uniqueTransferBuffers(buffers) {
  return [...new Set(buffers.filter((b) => b instanceof ArrayBuffer && b.byteLength > 0))];
}

function serializeOutputs(out) {
  const artifacts = [];
  const bundleFiles = {};

  const pushArtifact = (id, role, filename, description, bytes, opts = {}) => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    artifacts.push({ id, role, filename, description, bytes: u8, ...opts });
    bundleFiles[filename] = u8;
  };

  if (out.fseNative) {
    pushArtifact(
      "fse-stitched",
      "fse-stitched",
      "FSE_stitched_native.nii.gz",
      `Stitched FSE (${out.fseNative.dims.join("×")})`,
      writeNiftiBuffer({ dims: out.fseNative.dims, affine: out.fseNative.affine, data: out.fseNative.data, datatype: "int16" }),
      { kind: "base", dims: out.fseNative.dims.slice(0, 3), affine: Array.from(out.fseNative.affine) },
    );
  }
  if (out.fseResampled) {
    pushArtifact(
      "fse-resampled",
      "fse-resampled",
      "FSE_stitched_acq.nii.gz",
      `Resampled FSE (${out.fseResampled.dims.join("×")})`,
      writeNiftiBuffer({ dims: out.fseResampled.dims, affine: out.fseResampled.affine, data: out.fseResampled.data, datatype: "int16" }),
      { kind: "base", dims: out.fseResampled.dims.slice(0, 3), affine: Array.from(out.fseResampled.affine) },
    );
  }
  if (out.bodyMask) {
    const srcLabel = out.bodyMaskSource === "manual-edited"
      ? "edited"
      : out.bodyMaskSource === "uploaded"
        ? "uploaded"
        : "auto";
    pushArtifact(
      "body-mask",
      "body-mask",
      "limb_body_mask.nii.gz",
      `Limb body mask (${srcLabel})`,
      writeNiftiBuffer({ dims: out.bodyMask.dims, affine: out.bodyMask.affine, data: out.bodyMask.data, datatype: "uint8" }),
      { kind: "mask", editable: true, dims: out.bodyMask.dims.slice(0, 3), affine: Array.from(out.bodyMask.affine) },
    );
  }
  if (out.uteDes) {
    pushArtifact(
      "ute-des",
      "ute-des",
      "UTE_dES_stitched.nii.gz",
      `UTE dES tendon map (${out.uteDes.dims.join("×")})`,
      writeNiftiBuffer({ dims: out.uteDes.dims, affine: out.uteDes.affine, data: out.uteDes.data, datatype: "float32" }),
      { kind: "overlay", colormap: "warm", calMin: 0.05, calMax: 0.65, dims: out.uteDes.dims.slice(0, 3), affine: Array.from(out.uteDes.affine) },
    );
  }
  if (out.dtiStitched) {
    pushArtifact(
      "dti-stitched",
      "dti-stitched",
      "DTI_combined_stitched.nii.gz",
      `Stitched AP+PA DTI (${out.dtiStitched.dims.join("×")})`,
      writeNiftiBuffer({
        dims: out.dtiStitched.dims,
        affine: out.dtiStitched.affine,
        data: out.dtiStitched.data,
        datatype: "float32",
        pixdim4: out.provenance?.dtiPixdim4 || 0,
      }),
      { kind: "volume", dims: out.dtiStitched.dims.slice(0, 3), affine: Array.from(out.dtiStitched.affine) },
    );
    const enc = new TextEncoder();
    const bvalBytes = enc.encode(formatBval(out.dtiBvals));
    const bvecBytes = enc.encode(formatBvec(out.dtiBvecs));
    pushArtifact(
      "dti-bval",
      "dti-bval",
      "DTI_combined_stitched.bval",
      "Stitched DTI b-values (.bval)",
      bvalBytes,
      { kind: "sidecar" },
    );
    pushArtifact(
      "dti-bvec",
      "dti-bvec",
      "DTI_combined_stitched.bvec",
      "Stitched DTI gradient directions (.bvec)",
      bvecBytes,
      { kind: "sidecar" },
    );
  }
  if (out.tensor) {
    pushArtifact(
      "fa",
      "fa",
      "DTI_FA.nii.gz",
      "Fractional Anisotropy (FA)",
      writeNiftiBuffer({ dims: out.tensor.fa.dims, affine: out.tensor.fa.affine, data: out.tensor.fa.data, datatype: "float32" }),
      { kind: "overlay", colormap: "viridis", calMin: 0.05, calMax: 0.6, dims: out.tensor.fa.dims.slice(0, 3), affine: Array.from(out.tensor.fa.affine) },
    );
    pushArtifact(
      "md",
      "md",
      "DTI_MD.nii.gz",
      "Mean Diffusivity (MD)",
      writeNiftiBuffer({ dims: out.tensor.md.dims, affine: out.tensor.md.affine, data: out.tensor.md.data, datatype: "float32" }),
      { kind: "overlay", colormap: "plasma", calMin: 0, calMax: 0.0025, dims: out.tensor.md.dims.slice(0, 3), affine: Array.from(out.tensor.md.affine) },
    );
    bundleFiles["DTI_AD.nii.gz"] = writeNiftiBuffer({ dims: out.tensor.ad.dims, affine: out.tensor.ad.affine, data: out.tensor.ad.data, datatype: "float32" });
    bundleFiles["DTI_RD.nii.gz"] = writeNiftiBuffer({ dims: out.tensor.rd.dims, affine: out.tensor.rd.affine, data: out.tensor.rd.data, datatype: "float32" });
    bundleFiles["DTI_V1.nii.gz"] = writeNiftiBuffer({ dims: out.tensor.v1.dims, affine: out.tensor.v1.affine, data: out.tensor.v1.data, datatype: "float32" });
    bundleFiles["DTI_tensor.nii.gz"] = writeNiftiBuffer({ dims: out.tensor.tensor.dims, affine: out.tensor.tensor.affine, data: out.tensor.tensor.data, datatype: "float32" });
  }
  if (out.segmentation) {
    // An edit is applied by tracking again, which needs the diffusion stacks
    pushArtifact(
      "labels",
      "labels",
      "muscle_segmentation.nii.gz",
      `Muscle labels (${out.rois.length} ROIs)`,
      writeNiftiBuffer({ dims: out.segmentation.dims, affine: out.segmentation.affine, data: out.segmentation.data, datatype: "uint16" }),
      { kind: "labels", editable: Boolean(out.dtiStitched), dims: out.segmentation.dims.slice(0, 3), affine: Array.from(out.segmentation.affine) },
    );
  }

  const allStreamlines = [];
  const tractOverlays = [];
  for (const t of out.tracts) {
    if (!t.streamlines.length) continue;
    allStreamlines.push(...t.streamlines);
    const tck = writeTck(t.streamlines, { roi: t.roi.code, fa_cutoff: t.faCutoff });
    const vtk = writeVtkPolyData(t.streamlines, `LimbStack MRI ${t.roi.code} (${t.roi.name})`);
    const trx = writeTrx(t.streamlines, out.dtiStitched);
    bundleFiles[`tracts/${t.roi.code}.tck`] = tck;
    bundleFiles[`tracts/${t.roi.code}.vtk`] = vtk;
    bundleFiles[`tracts/${t.roi.code}.trx`] = trx;
    tractOverlays.push({
      code: t.roi.code,
      name: t.roi.name,
      color: t.roi.color,
      count: t.streamlines.length,
      tckBytes: tck,
    });
  }
  if (allStreamlines.length > 0) {
    const combinedTck = writeTck(allStreamlines, { muscles: out.tracts.length });
    pushArtifact(
      "tracts",
      "tracts",
      "muscle_fibres_all.tck",
      `Muscle fibre tracts (${allStreamlines.length} streamlines)`,
      combinedTck,
      { kind: "tracts" },
    );
  }

  if (out.metrics.length > 0) {
    const csv = formatMetricsTable(out.metrics, ",");
    const tsv = formatMetricsTable(out.metrics, "\t");
    pushArtifact(
      "metrics",
      "metrics",
      "muscle_metrics.csv",
      `Muscle metrics table (${out.metrics.length} ROIs)`,
      new TextEncoder().encode(csv),
      { kind: "table" },
    );
    bundleFiles["muscle_metrics.tsv"] = new TextEncoder().encode(tsv);
  }

  bundleFiles["provenance.json"] = new TextEncoder().encode(JSON.stringify({
    ...out.provenance,
    fseSeams: out.fseSeams,
    dtiSeams: out.dtiSeams,
    uteSeams: out.uteSeams,
    warnings: out.warnings,
  }, null, 2));

  return {
    artifacts,
    tractOverlays,
    bundleFiles,
    metrics: out.metrics,
    labelSpaceId: out.labelSpaceId,
    rois: out.rois.map(({ code, name, color, labelValues, voxelCount, source }) => ({
      code, name, color, labelValues, voxelCount, source,
    })),
    seams: {
      fse: out.fseSeams,
      dti: out.dtiSeams,
      ute: out.uteSeams,
    },
    warnings: out.warnings,
    provenance: out.provenance,
  };
}

function postResult(out) {
  progress(0.98, "Preparing outputs…");
  const result = serializeOutputs(out);
  const transfer = uniqueTransferBuffers(Object.values(result.bundleFiles).map((bytes) => bytes.buffer));
  self.postMessage({ type: "complete", result }, transfer);
}

function lookupByPathOrUniqueBase(pathMap, baseMap, pathStem, baseStem) {
  if (pathMap.has(pathStem)) return pathMap.get(pathStem);
  const candidates = baseMap.get(baseStem);
  if (candidates && candidates.length === 1) return candidates[0];
  return null;
}

function parseInputEntries(rawFiles) {
  const sidecarsPath = new Map();
  const sidecarsBase = new Map();
  const bvalsPath = new Map();
  const bvalsBase = new Map();
  const bvecsPath = new Map();
  const bvecsBase = new Map();
  const transforms = [];
  const textDec = new TextDecoder();

  const pushMap = (pathMap, baseMap, pathStem, baseStem, value) => {
    pathMap.set(pathStem, value);
    if (!baseMap.has(baseStem)) baseMap.set(baseStem, []);
    baseMap.get(baseStem).push(value);
  };

  for (const f of rawFiles) {
    const lower = f.name.toLowerCase();
    const pathStem = normalizePathStem(f.name);
    const baseStem = normalizeStem(f.name);
    const u8 = new Uint8Array(f.buffer);
    if (lower.endsWith(".json")) {
      try {
        pushMap(sidecarsPath, sidecarsBase, pathStem, baseStem, JSON.parse(textDec.decode(u8)));
      } catch {
        // ignore non-BIDS JSON
      }
    } else if (/\.bvals?$/i.test(lower)) {
      pushMap(bvalsPath, bvalsBase, pathStem, baseStem, parseBval(textDec.decode(u8)));
    } else if (/\.bvecs?$/i.test(lower)) {
      pushMap(bvecsPath, bvecsBase, pathStem, baseStem, parseBvec(textDec.decode(u8)));
    } else if (lower.endsWith(".mat") || lower.endsWith(".tfm") || f.roleHint === "transform") {
      try {
        const parsed = parseSlicerTransform(u8, f.name);
        transforms.push({ name: f.name, forwardRas: parsed.forwardRas });
      } catch (err) {
        log(`Skipping transform ${f.name}: ${err.message}`, "analysis");
      }
    }
  }

  const items = [];
  for (const f of rawFiles) {
    if (!/\.nii(\.gz)?$/i.test(f.name)) continue;
    const pathStem = normalizePathStem(f.name);
    const baseStem = normalizeStem(f.name);
    items.push({
      name: f.name,
      volume: parseNiftiBuffer(new Uint8Array(f.buffer)),
      sidecar: lookupByPathOrUniqueBase(sidecarsPath, sidecarsBase, pathStem, baseStem),
      bval: lookupByPathOrUniqueBase(bvalsPath, bvalsBase, pathStem, baseStem),
      bvec: lookupByPathOrUniqueBase(bvecsPath, bvecsBase, pathStem, baseStem),
      roleHint: f.roleHint ?? null,
    });
  }
  return { items, transforms };
}

function extractZipArchive(buffer, archiveName, roleHint) {
  let fileCount = 0;
  let totalBytes = 0;
  const ignoredExt = /\.(m|sh|txt|cnf|md|png|jpg|jpeg|gif|csv|tsv|pdf|py|ds_store)$/i;

  const unzipped = unzipSync(new Uint8Array(buffer), {
    filter(file) {
      const clean = file.name.replace(/\\/g, "/");
      if (!clean || clean.endsWith("/") || clean.includes("__MACOSX/")) return false;
      if (clean.split("/").some((seg) => seg === ".." || seg.startsWith("."))) return false;
      const base = clean.split("/").pop();
      if (!base || ignoredExt.test(base)) return false;
      fileCount++;
      totalBytes += file.originalSize || 0;
      if (fileCount > MAX_ZIP_FILES || totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error(`Archive ${archiveName} exceeds safety limits (${MAX_ZIP_FILES} files or 1.5 GiB uncompressed).`);
      }
      return true;
    },
  });

  const direct = [];
  const dicomCandidates = [];
  for (const [innerPath, bytes] of Object.entries(unzipped)) {
    const clean = innerPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const base = clean.split("/").pop();
    const copy = bytes.slice().buffer;
    if (/\.(nii\.gz|nii|json|bvals?|bvecs?|mat|tfm)$/i.test(base)) {
      direct.push({ name: clean, buffer: copy, roleHint });
    } else {
      dicomCandidates.push({ name: clean, buffer: copy, roleHint });
    }
  }
  return { direct, dicomCandidates };
}

self.onmessage = async ({ data: msg }) => {
  try {
    if (msg.type === "extract-zip") {
      const extracted = extractZipArchive(msg.buffer, msg.name || "archive.zip", msg.roleHint ?? null);
      const transfer = uniqueTransferBuffers([
        ...extracted.direct.map((e) => e.buffer),
        ...extracted.dicomCandidates.map((e) => e.buffer),
      ]);
      self.postMessage({ type: "zip-extracted", ...extracted }, transfer);
      return;
    }

    if (msg.type === "bundle") {
      const bytes = zipSync(msg.files, { level: 3 });
      self.postMessage({ type: "bundled", bytes }, [bytes.buffer]);
      return;
    }

    if (msg.type === "classify") {
      const { items, transforms } = parseInputEntries(msg.files);
      const study = classifyStudy(items, transforms);
      const bodyPart = inferAnatomicalRegion({
        labelMapVolume: study.segmentation?.labelMap?.volume ?? null,
        filenames: items.map((i) => i.name),
        fallbackBodyPart: study.bodyPart,
      });
      const acqMatrix = study.acqMatrixFromSidecar
        ? study.acqMatrix
        : (bodyPart === "arm" ? 192 : 256);
      self.postMessage({
        type: "classified",
        summary: {
          bodyPart,
          acqMatrix,
          acqMatrixFromSidecar: study.acqMatrixFromSidecar,
          counts: study.counts,
          warnings: study.warnings,
          stacks: study.stacks.map((s) => ({
            index: s.index,
            zMin: Math.round(s.zRange.minZ),
            zMax: Math.round(s.zRange.maxZ),
            fse: s.fse?.base ?? null,
            ute: [s.ute.e1?.base ?? null, s.ute.e2?.base ?? null],
            dwi: [s.dwi.ap?.base ?? null, s.dwi.pa?.base ?? null],
            mask: s.bodyMask?.base ?? null,
            transform: s.transform?.name ?? null,
          })),
        },
      });
      return;
    }

    if (msg.type === "run") {
      progress(0.02, "Parsing study volumes…");
      const { items, transforms } = parseInputEntries(msg.files);
      const study = classifyStudy(items, transforms);

      const segMode = msg.options.segmentationMode ?? "auto";
      let runSegmentation = false;
      const inferredBodyPart = inferAnatomicalRegion({
        labelMapVolume: study.segmentation?.labelMap?.volume ?? null,
        filenames: items.map((i) => i.name),
        fallbackBodyPart: study.bodyPart,
      });
      const effectiveBodyPart = msg.options.bodyPart ?? inferredBodyPart;
      let muscleMapModel = effectiveBodyPart === "arm" ? "forearm" : "wholebody";
      if (segMode === "auto") {
        runSegmentation = !study.counts.hasSegmentation && study.counts.fse > 0;
      } else if (segMode.startsWith("musclemap-")) {
        runSegmentation = true;
        muscleMapModel = segMode.slice("musclemap-".length);
        study.segmentation = { labelMap: null, muscleMasks: [] };
      } else if (segMode === "none") {
        runSegmentation = false;
        study.segmentation = { labelMap: null, muscleMasks: [] };
      }

      const labelScheme = msg.options.labelScheme ?? "auto";
      lastLabelScheme = labelScheme;

      const editedBodyMask = msg.editedBodyMaskBuffer
        ? parseNiftiBuffer(new Uint8Array(msg.editedBodyMaskBuffer))
        : null;
      const editedLabels = msg.editedLabels
        ? { ...msg.editedLabels, volume: parseNiftiBuffer(new Uint8Array(msg.editedLabels.buffer)) }
        : null;

      const engines = createEngines();
      const out = await runLimbStackPipeline(
        study,
        {
          ...msg.options,
          editedBodyMask,
          editedLabels,
          labelScheme,
          runSegmentation,
          muscleMapModel,
          onProgress: progress,
          onLog: log,
        },
        engines,
      );

      lastState = out;
      postResult(out);
      return;
    }

    if (msg.type === "retrack") {
      if (!lastState?.dtiStitched) {
        throw new Error("Process DTI stacks before re-running tractography.");
      }
      if (msg.editedLabelsBuffer) {
        lastState.segmentation = parseNiftiBuffer(new Uint8Array(msg.editedLabelsBuffer));
        lastState.rois = extractMuscleRois({
          labelMapVolume: lastState.segmentation,
          labelSpaceId: lastState.labelSpaceId,
          labelScheme: lastLabelScheme,
        });
      }
      const dtiGrid = {
        dims: lastState.dtiStitched.dims.slice(0, 3),
        affine: lastState.dtiStitched.affine,
      };
      const uteGrid = lastState.uteDes
        ? { dims: lastState.uteDes.dims.slice(0, 3), affine: lastState.uteDes.affine }
        : null;

      lastState.tracts = [];
      lastState.metrics = [];
      const { faCutoff = 0.1, maxAngleDeg = 60, trackScale = 0.5 } = msg.options ?? {};
      lastState.provenance = {
        ...lastState.provenance,
        faCutoff,
        maxAngleDeg,
        trackScale,
        retracked: true,
        labelsEdited: Boolean(msg.editedLabelsBuffer || lastState.provenance?.labelsEdited),
      };

      for (let i = 0; i < lastState.rois.length; i++) {
        const roi = lastState.rois[i];
        progress(0.1 + (i / Math.max(1, lastState.rois.length)) * 0.85, `Tracking ${roi.code} (${roi.name})…`);
        const anatMask = roi.maskVolume ?? buildBinaryRoiMask(lastState.segmentation, roi.labelValues);
        const dtiMask = resampleVolumeToGrid(anatMask, dtiGrid, { interpolation: "nearest" });
        const uteMask = uteGrid ? resampleVolumeToGrid(anatMask, uteGrid, { interpolation: "nearest" }) : null;
        const targetCount = Math.max(10, Math.round(roi.defaultTracks * trackScale));
        const tractResult = trackMuscleFibers({
          dwiVol: lastState.dtiStitched,
          bvals: lastState.dtiBvals,
          bvecs: lastState.dtiBvecs,
          roiMask: dtiMask,
          select: targetCount,
          faCutoff,
          maxAngleDeg,
          seed: 1337 + i * 97,
        });
        lastState.tracts.push({ roi, ...tractResult });
        lastState.metrics.push(computeMuscleMetrics({
          roi,
          anatomicalMaskVol: anatMask,
          dtiRoiMaskVol: dtiMask,
          tensorResult: lastState.tensor,
          uteRoiMaskVol: uteMask,
          desVol: lastState.uteDes,
          desValidMask: lastState.uteValidMask,
          tractResult,
        }));
      }

      postResult(lastState);
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message ?? String(error) });
  }
};
