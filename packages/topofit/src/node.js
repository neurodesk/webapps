import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as ort from 'onnxruntime-node';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import manifest from '../model.manifest.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import { MODELS, runTopofit } from './pipeline.js';

// Only assets a supported model can load are installed: a graph for a model the pipeline refuses is dead weight.
export const MODEL_ASSETS = manifest.assets.filter(({ filename }) => (
  !filename.startsWith('topofit-') || MODELS.some((model) => filename.startsWith(`topofit-${model}-`))
));

export { resolveThreads };

const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'topofit',
  envVar: 'NEURODESK_TOPOFIT_MODEL_DIR',
  assets: MODEL_ASSETS,
  revision: manifest.release,
  baseUrl: manifest.base_url,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  return MODEL_CACHE.downloadModels({ cacheDir, offline, onProgress });
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  const models = process.env.NEURODESK_TOPOFIT_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
    ...(models ? { models } : {}),
  };
}

export async function reconstruct({
  input,
  output,
  model = 't1w-1mm',
  conform = true,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('An input image and an output directory are required.');
  const intraOpNumThreads = resolveThreads(threads);
  const destination = resolve(output);
  await assertNewOutput(destination);
  const source = await readFile(input);
  const assets = new Map(MODEL_ASSETS.map((asset) => [asset.filename, asset]));
  const sessionOptions = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads,
    interOpNumThreads: 1,
  };
  const result = await runTopofit({
    buffer: arrayBuffer(source),
    model,
    conform,
    async loadAsset(name) {
      const asset = assets.get(name);
      if (!asset) throw new Error(`TopoFit release ${manifest.release} does not install ${name}.`);
      return arrayBuffer(await MODEL_CACHE.loadAsset(asset, { cacheDir, offline, onProgress: (message) => onProgress(undefined, message) }));
    },
    createSession: (bytes) => ort.InferenceSession.create(new Uint8Array(bytes), sessionOptions),
    Tensor: ort.Tensor,
    onProgress,
    runtime: {
      app: `TopoFit command line ${packageJson.version}`,
      release: manifest.release,
      assets: Object.fromEntries(manifest.assets.map(({ filename, sha256: digest }) => [filename, digest])),
      inference: 'ONNX Runtime Node',
      onnxruntime: ort.env.versions.node,
      executionProvider: 'cpu',
      threads: intraOpNumThreads,
      graphOptimizationLevel: 'all',
    },
  });
  await mkdir(destination, { recursive: true });
  for (const file of result.files) await writeAtomically(join(destination, file.name), new Uint8Array(file.bytes));
  return { output: destination, files: result.files.map((file) => file.name), elapsedSeconds: result.elapsedSeconds };
}
