// Browser Web Worker driver for @neurodesk/brats-preprocess.
// Reuses @neurodesk/greedy (wasm-single, identical bytes to Node), @neurodesk/synthstrip
// (slab-wise browser session), @neurodesk/brain-extraction BET WASM, and MindGrab.
import { gunzip, registerMultichannelAffineGreedy, resliceAffineGreedy } from '@neurodesk/greedy';
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { createBrowserSession } from '@neurodesk/synthstrip/browser';
import { SYNTHSTRIP_MODEL } from '@neurodesk/synthstrip/model';
import { runBet } from '@neurodesk/brain-extraction/bet';
import { betRuntime } from '@neurodesk/brain-extraction/bet-runtime';
import { runMindgrab } from '@neurodesk/brain-extraction/mindgrab';
import mindgrabPackage from '@brainchop/core/package.json' with { type: 'json' };
import { SRI24_TEMPLATE } from './template.js';
import { decidePreprocessing } from './detect.js';
import { readNativeNiftiAsync } from './nifti.js';
import { backprojectLabelsNearest, backprojectProbabilities, preprocessForBrats } from './pipeline.js';

export { readNativeNiftiAsync as readNativeNiftiBrowser };

let greedyReady = null;
let cachedBetRuntime = null;

async function getBrowserGreedy(greedyWasmUrl) {
  greedyReady ??= (async () => {
    const api = await import('@neurodesk/greedy/wasm-single');
    await api.default(greedyWasmUrl ? { module_or_path: greedyWasmUrl } : undefined);
    return api;
  })();
  return greedyReady;
}

function makeGreedyCallbacks(api) {
  return {
    registerRigid: async ({ fixed, moving, movingMask = null, metric, iterations, imageCenters, initial }) =>
      registerMultichannelAffineGreedy({
        api,
        channels: [{ fixed, moving }],
        movingMask,
        dof: 6,
        metric,
        iterations,
        imageCenters,
        initial,
      }),
    resliceAffine: async ({ fixed, moving, matrix, interpolation, fill }) =>
      resliceAffineGreedy({ api, fixed, moving, matrix, interpolation, fill }),
  };
}

async function extractBrainBrowser({
  volume,
  method,
  ort,
  assetBase,
  backend = 'auto',
  withMindgrabBackend,
  onProgress = () => {},
  onLog = () => {},
}) {
  if (method === 'synthstrip') {
    return runSynthstrip({
      volume,
      async loadModel() {
        const { url, bytes, sha256 } = SYNTHSTRIP_MODEL;
        onProgress(0, 'Downloading SynthStrip model…');
        const modelBytes = await fetchModel({ url, integrity: { bytes, sha256 } }, {
          onProgress: ({ fraction }) => onProgress((fraction || 0) * 0.15, 'Downloading SynthStrip model…'),
        });
        return { bytes: modelBytes, hash: sha256 };
      },
      createSession: (bytes, dims) => createBrowserSession(bytes, dims, ort, { asset: SYNTHSTRIP_MODEL }),
      Tensor: ort.Tensor,
      onProgress,
    });
  }
  if (method === 'bet') {
    if (!cachedBetRuntime) {
      const response = await fetch(new URL('bet/bet.wasm', assetBase));
      if (!response.ok) throw new Error(`BET runtime: HTTP ${response.status}`);
      cachedBetRuntime = betRuntime(await WebAssembly.compile(await response.arrayBuffer()));
    }
    return runBet({ volume, runtime: cachedBetRuntime, fractionalIntensity: 0.5, onProgress });
  }
  if (method === 'mindgrab') {
    const mindgrab = await import('@brainchop/core');
    const { segment } = withMindgrabBackend ? withMindgrabBackend(mindgrab) : mindgrab;
    return runMindgrab({
      volume,
      backend,
      runtime: { segment, version: mindgrabPackage.version },
      assetPath: new URL('mindgrab/', assetBase).href,
      onProgress,
      onLog,
    });
  }
  throw new Error(`Unsupported skull-strip method "${method}".`);
}

export async function preprocessForBratsBrowser({
  volumes,
  roles,
  mode = 'auto',
  skullStrip = 'synthstrip',
  ort,
  assetBase,
  greedyWasmUrl,
  backend = 'auto',
  withMindgrabBackend,
  onProgress = () => {},
  onLog = () => {},
  signal,
}) {
  const activeRoles = (roles ?? Object.keys(volumes)).filter((r) => Boolean(volumes[r]));
  const selected = Object.fromEntries(activeRoles.map((r) => [r, volumes[r]]));
  const decision = decidePreprocessing({ volumes: selected, mode, skullStrip });

  let templateNii = null;
  let greedy = null;
  if (decision.run) {
    onProgress(0.02, 'Downloading SRI24 template…');
    const tplGz = await fetchModel(
      { url: SRI24_TEMPLATE.url, integrity: { bytes: SRI24_TEMPLATE.bytes, sha256: SRI24_TEMPLATE.sha256 } },
      { onProgress: ({ fraction }) => onProgress(0.02 + 0.03 * (fraction || 0), 'Downloading SRI24 template…') },
    );
    templateNii = await gunzip(tplGz);
    const api = await getBrowserGreedy(greedyWasmUrl);
    greedy = makeGreedyCallbacks(api);
  }

  return preprocessForBrats({
    volumes: selected,
    roles: activeRoles,
    mode,
    skullStrip,
    decision,
    templateNii,
    registerRigid: greedy?.registerRigid,
    resliceAffine: greedy?.resliceAffine,
    extractBrain: ({ volume, method, onProgress: p, onLog: l }) =>
      extractBrainBrowser({ volume, method, ort, assetBase, backend, withMindgrabBackend, onProgress: p, onLog: l }),
    onProgress,
    onLog,
    signal,
  });
}

export async function backprojectProbabilitiesBrowser({
  channels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  greedyWasmUrl,
  signal,
}) {
  const api = await getBrowserGreedy(greedyWasmUrl);
  const { resliceAffine } = makeGreedyCallbacks(api);
  return backprojectProbabilities({
    channels,
    atlasDims,
    atlasAffine,
    nativeCentreNii,
    centerToAtlasMatrix,
    resliceAffine,
    signal,
  });
}

export async function backprojectLabelsBrowser({
  labels,
  atlasDims,
  atlasAffine,
  nativeCentreNii,
  centerToAtlasMatrix,
  greedyWasmUrl,
  signal,
}) {
  const api = await getBrowserGreedy(greedyWasmUrl);
  const { resliceAffine } = makeGreedyCallbacks(api);
  return backprojectLabelsNearest({
    labels,
    atlasDims,
    atlasAffine,
    nativeCentreNii,
    centerToAtlasMatrix,
    resliceAffine,
    signal,
  });
}
