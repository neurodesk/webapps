// Lightweight WASM worker for SynthStrip brain extraction (streamed slabbed WASM)
// and Greedy rigid/affine registration + MNI ICBM152 2009a localization.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import initGreedy, * as greedyApi from '@neurodesk/greedy/wasm-single';
import { gunzip, registerAffineGreedy, registerRigidGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import { readVolume, writeVolume } from '@neurodesk/synthsr';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { createBrowserSession as createStripSession } from '@neurodesk/synthstrip/browser';
import { createOrtWorkerRuntime, fetchModel } from '@neurodesk/webapp-components/worker';
import { mniAtlasAssets, SYNTHSTRIP } from '@neurodesk/aria-report/assets';
import { invertAffine4 } from '@neurodesk/tumour-report/preprocess';
import { parseGreedyMatrix } from '@neurodesk/aria-report/location';

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 4,
  onLog: (message) => self.postMessage({ type: 'log', message }),
});

let greedyReady = null;
let synthstripBytes = null;

async function ensureGreedy() {
  if (!greedyReady) greedyReady = initGreedy().then(() => greedyApi);
  return greedyReady;
}

async function fetchAsset(asset, label) {
  const buf = await fetchModel(
    { url: asset.url, integrity: { bytes: asset.bytes, sha256: asset.sha256 } },
    {
      onProgress: ({ fraction }) => {
        self.postMessage({ type: 'progress', fraction: fraction || 0, message: `Downloading ${label}…` });
      },
    },
  );
  return new Uint8Array(buf);
}

self.onmessage = async ({ data: req }) => {
  try {
    if (req.op === 'synthstrip') {
      await ortRuntime.configure();
      const { volume, label = 'scan' } = req;
      const result = await runSynthstrip({
        volume,
        loadModel: async () => {
          if (!synthstripBytes) synthstripBytes = await fetchAsset(SYNTHSTRIP, 'SynthStrip brain model');
          return { bytes: synthstripBytes, hash: SYNTHSTRIP.sha256 };
        },
        createSession: (bytes, dims) => createStripSession(bytes, dims, ort, { asset: SYNTHSTRIP }),
        Tensor: ort.Tensor,
        onProgress: (value, message) => {
          self.postMessage({ type: 'progress', fraction: value, message: `Brain mask (${label}): ${message}` });
        },
      });
      const mask = Uint8Array.from(result.mask.data, (v) => (v ? 1 : 0));
      self.postMessage({ type: 'result', mask }, [mask.buffer]);
      return;
    }

    if (req.op === 'registerRigid') {
      const api = await ensureGreedy();
      const fixedNii = new Uint8Array(writeVolume(req.fixedVolume, 'fixed'));
      const movingNii = new Uint8Array(writeVolume(req.movingVolume, 'moving'));
      self.postMessage({ type: 'progress', fraction: 0.25, message: `Rigidly registering ${req.label || 'baseline'}…` });
      const matrix = registerRigidGreedy({
        api,
        fixed: fixedNii,
        moving: movingNii,
        iterations: req.iterations || '100x50x10',
      });
      let reslicedData = null;
      let coverageData = null;
      if (req.reslice !== false) {
        self.postMessage({ type: 'progress', fraction: 0.75, message: `Reslicing ${req.label || 'baseline'}…` });
        const outBytes = resliceAffineGreedy({
          api,
          fixed: fixedNii,
          moving: movingNii,
          matrix,
          interpolation: req.interpolation || 'linear',
          fill: 0,
        });
        const vol = readVolume(outBytes.slice().buffer);
        reslicedData = Float32Array.from(vol.data);

        if (req.resliceCoverage) {
          const ones = new Float32Array(req.movingVolume.data.length).fill(1);
          const onesNii = new Uint8Array(writeVolume({ ...req.movingVolume, data: ones }, 'fov'));
          const covBytes = resliceAffineGreedy({
            api,
            fixed: fixedNii,
            moving: onesNii,
            matrix,
            interpolation: 'linear',
            fill: 0,
          });
          coverageData = Float32Array.from(readVolume(covBytes.slice().buffer).data);
        }
      }
      const transfers = [];
      if (reslicedData) transfers.push(reslicedData.buffer);
      if (coverageData) transfers.push(coverageData.buffer);
      self.postMessage({ type: 'result', matrix, reslicedData, coverageData }, transfers);
      return;
    }

    if (req.op === 'resliceMask') {
      const api = await ensureGreedy();
      const fixedNii = new Uint8Array(writeVolume(req.fixedVolume, 'fixed'));
      const movingMaskNii = new Uint8Array(writeVolume(req.movingMaskVolume, 'mask'));
      const outBytes = resliceAffineGreedy({
        api,
        fixed: fixedNii,
        moving: movingMaskNii,
        matrix: req.matrix,
        interpolation: 'nearest',
        fill: 0,
      });
      const vol = readVolume(outBytes.slice().buffer);
      const mask = Uint8Array.from(vol.data, (v) => (v >= 0.5 ? 1 : 0));
      self.postMessage({ type: 'result', mask }, [mask.buffer]);
      return;
    }

    if (req.op === 'mniLocate') {
      const api = await ensureGreedy();
      const atlases = mniAtlasAssets();
      const [tplGz, lobesGz, latGz] = await Promise.all([
        fetchAsset(atlases.template, 'MNI ICBM152 template'),
        fetchAsset(atlases.lobes, 'MNI cortical lobe atlas'),
        fetchAsset(atlases.lateralisation, 'MNI lateralisation atlas'),
      ]);
      const tplNii = await gunzip(tplGz);
      const lobesVol = readVolume((await gunzip(lobesGz)).slice().buffer);
      const latVol = readVolume((await gunzip(latGz)).slice().buffer);

      // Brain-masked moving volume for cleaner NMI affine registration to MNI brain template
      const masked = new Float32Array(req.volume.data.length);
      for (let i = 0; i < masked.length; i++) {
        masked[i] = !req.brainMask || req.brainMask[i] ? req.volume.data[i] : 0;
      }
      const movingNii = new Uint8Array(writeVolume({ ...req.volume, data: masked }, 'brain-masked'));
      self.postMessage({ type: 'progress', fraction: 0.4, message: 'Aligning brain to MNI ICBM152 (affine)…' });
      const mniToNativeText = registerAffineGreedy({
        api,
        fixed: tplNii,
        moving: movingNii,
        iterations: '100x50x10',
      });
      const nativeToMniMatrix = invertAffine4(parseGreedyMatrix(mniToNativeText));
      const lobesData = Uint8Array.from(lobesVol.data);
      const latData = Uint8Array.from(latVol.data);
      self.postMessage(
        {
          type: 'result',
          nativeToMniMatrix,
          atlasDims: lobesVol.dims,
          atlasAffine: lobesVol.affine,
          lobesData,
          latData,
        },
        [lobesData.buffer, latData.buffer],
      );
      return;
    }

    throw new Error(`Unknown reg-worker op: ${req.op}`);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
