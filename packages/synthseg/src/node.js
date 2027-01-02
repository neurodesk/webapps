// The synthseg command line: the web app's pipeline (./pipeline.js and the Rust wasm) with ONNX Runtime's
// CPU provider in place of WebGPU. It writes the app's downloads for one input.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import * as ort from 'onnxruntime-node';
import { createModelCache, offlineByDefault, probeOnnxRuntime, resolveThreads, sha256Bytes as sha256 } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import { summarizeLabels } from '@neurodesk/webapp-components/automation';
import freesurferLut from '@neurodesk/webapp-components/automation/freesurfer-lut' with { type: 'json' };
import { operationParametersSchema } from '@neurodesk/webapp-components/automation/parameters';
import { readNifti } from '@neurodesk/webapp-components/file-io';
import manifest from '../model.manifest.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import PARAMETERS from './parameters.json' with { type: 'json' };
import { runSynthseg } from './pipeline.js';
import { LABELS_ARTIFACT, TISSUES, TISSUE_ARTIFACT, looksLikeCt, outputNames, outputStem, volumesCsv } from './results.js';
import { loadSynthseg } from './wasm.js';

export { PARAMETERS };

export const MODEL_ASSETS = Object.freeze(manifest.assets.map((asset) => Object.freeze({ ...asset, url: `${manifest.base_url}${asset.filename}` })));

const SCHEMA = operationParametersSchema(PARAMETERS);

export { resolveThreads };

const arrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

const MODEL_CACHE = createModelCache({
  app: 'synthseg',
  envVar: 'NEURODESK_SYNTHSEG_MODEL_DIR',
  assets: MODEL_ASSETS,
  revision: MODEL_ASSETS[0].sha256.slice(0, 16),
  progressMessage: (asset) => `Downloading ${asset.filename} (${Math.round(asset.bytes / 1e6)} MB)…`,
});

// Named after the model's digest, so a re-pinned model never meets a stale cached copy.
export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  for (const asset of MODEL_ASSETS) await MODEL_CACHE.loadAsset(asset, { cacheDir, offline, onProgress });
  return { directory: resolve(cacheDir), count: MODEL_ASSETS.length, sha256: MODEL_ASSETS[0].sha256 };
}

async function loadWasm() {
  return loadSynthseg(await readFile(new URL('./synthseg.wasm', import.meta.url)));
}

export async function checkInstallation() {
  const { onnxRuntime, executionProvider } = await probeOnnxRuntime(ort);
  await loadWasm();
  const models = process.env.NEURODESK_SYNTHSEG_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime,
    executionProvider,
    preprocessing: 'synthseg.wasm',
    ...(models ? { models } : {}),
  };
}

/** The app's `segment` parameters, checked against the same schema; `ct` stays undefined to detect it. */
export function parseParameters(values = {}) {
  const parsed = SCHEMA.safeParse(Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)));
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const key = String(issue.path[0] ?? '');
  const choices = PARAMETERS[key]?.enum ? ` (${PARAMETERS[key].enum.join(' or ')})` : '';
  throw new Error(`--${key}: ${issue.message}${choices}.`);
}

// onnxruntime-node wrapped in the session contract runSynthseg expects. ORT output is NCDHW.
function cpuSession(intraOpNumThreads) {
  return async (bytes) => {
    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['cpu'],
      intraOpNumThreads,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
    });
    return {
      async run(feeds) {
        const tensor = new ort.Tensor('float32', await feeds.input.getData(), feeds.input.dims);
        const outputs = await session.run({ [session.inputNames[0]]: tensor });
        const output = outputs[session.outputNames[0]];
        return { output: { dims: output.dims, type: 'float32', getData: async () => output.data, dispose: () => output.dispose?.() } };
      },
      release: () => session.release(),
    };
  };
}

const describe = (filename, bytes) => ({ filename, bytes: bytes.length, sha256: sha256(bytes) });

export async function segment({
  input,
  output,
  mode,
  ct,
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('An input image and an output directory are required.');
  const parameters = parseParameters({ mode, ct });
  const intraOpNumThreads = resolveThreads(threads);
  const destination = resolve(output);
  await assertNewOutput(destination);
  if (!/\.nii(\.gz)?$/i.test(input)) throw new Error('Choose a .nii or .nii.gz image.');
  const source = await readFile(input);
  // The model is verified before any computation, so a missing or corrupt file fails at once.
  const model = await MODEL_CACHE.loadAsset(MODEL_ASSETS[0], { cacheDir, offline, onProgress: (message) => onProgress(undefined, message) });
  if (parameters.ct === undefined) {
    parameters.ct = looksLikeCt((await readNifti(arrayBuffer(source))).data);
    if (parameters.ct) onProgress(undefined, 'Detected Hounsfield-unit CT; enabling CT mode (0–80 HU).');
  }
  const { buffer, provenance, volumes, tissues } = await runSynthseg({
    buffer: arrayBuffer(source),
    options: { fast: parameters.mode === 'fast', ct: parameters.ct },
    wasm: await loadWasm(),
    loadModel: async () => ({ bytes: model, hash: MODEL_ASSETS[0].sha256 }),
    createSession: cpuSession(intraOpNumThreads),
    onProgress,
    runtime: {
      app: `SynthSeg command line ${packageJson.version}`,
      inference: 'ONNX Runtime Node',
      onnxRuntime: ort.env.versions.node,
      executionProvider: 'cpu',
      threads: intraOpNumThreads,
    },
  });
  const labels = new Uint8Array(buffer);
  const names = outputNames(basename(input));
  const report = {
    schemaVersion: 1,
    app: 'synthseg',
    appVersion: packageJson.version,
    runId: randomUUID(),
    status: 'succeeded',
    inputs: { image: describe(basename(input), source) },
    parameters,
    provenance,
    artifacts: {
      labels: { ...LABELS_ARTIFACT, ...describe(names.labels, labels) },
      ...Object.fromEntries(TISSUES.map((tissue) => [tissue, { ...TISSUE_ARTIFACT, ...describe(names[tissue], new Uint8Array(tissues[tissue])) }])),
    },
    measurements: { ...summarizeLabels(await readNifti(buffer), freesurferLut), softVolumesMm3: volumes },
  };
  await mkdir(destination, { recursive: true });
  await writeAtomically(join(destination, names.labels), labels);
  await writeAtomically(join(destination, names.report), `${JSON.stringify(report, null, 2)}\n`);
  await writeAtomically(join(destination, names.volumes), volumesCsv(outputStem(basename(input)), volumes));
  for (const tissue of TISSUES) await writeAtomically(join(destination, names[tissue]), new Uint8Array(tissues[tissue]));
  const peakMemoryMb = Math.round(process.resourceUsage().maxRSS / 1024);
  const files = [names.labels, names.report, names.volumes, ...TISSUES.map((tissue) => names[tissue])];
  return { output: destination, files, parameters, provenance, peakMemoryMb };
}
