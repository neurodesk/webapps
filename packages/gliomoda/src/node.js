// Node.js execution and verified ONNX model cache driver for @neurodesk/gliomoda.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createModelCache, offlineByDefault as offlineDefault, probeOnnxRuntime } from '@neurodesk/node-drivers/models';
import { claimOutputDir } from '@neurodesk/node-drivers/output-dir';
import { validatePreprocessMode, validateSkullStripMethod } from '@neurodesk/brats-preprocess';
import {
  PREPROCESS_ASSETS,
  backprojectProbabilitiesNode,
  checkPreprocessAssets,
  checkPreprocessRuntimes,
  downloadPreprocessAssets,
  preprocessForBratsNode,
  readNativeNiftiNode,
} from '@neurodesk/brats-preprocess/node';
import packageJson from '../package.json' with { type: 'json' };
import { MODELS, manifest, modelById } from './models.js';
import {
  MODALITIES,
  SEQUENCE_PRESETS,
  assertRequestedSequences,
  finalizeGlioModaSegmentation,
  modeFor,
  segmentGlioma,
  validateSequencesOption,
} from './pipeline.js';
import { caseName, segmentationResults } from './results.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { MODELS, manifest, modelById };

// Default offline portable bundle covers every T1c-containing PlainConvUNet combination
// (t1c alone, 2-seq pairs, 3-seq t1c+t1n+t2w, and full 4-seq BraTS).
export const BUNDLED_MODEL_IDS = Object.freeze([
  't1c',
  't1c-t2f',
  't1c-t1n',
  't1c-t2w',
  't1c-t1n-t2w',
  't1c-t2f-t1n-t2w',
]);
export const BUNDLED_MODELS = Object.freeze(BUNDLED_MODEL_IDS.map((id) => modelById(id)));
export { SEQUENCE_PRESETS, assertRequestedSequences, validateSequencesOption };

const MODEL_CACHE = createModelCache({
  app: 'gliomoda',
  envVar: 'NEURODESK_GLIOMODA_MODEL_DIR',
  assets: [...BUNDLED_MODELS, ...PREPROCESS_ASSETS],
  trimEnv: true,
  streamDownload: true,
  checksumErrorMessage: (asset, filePath) => `${asset.filename} failed checksum verification: ${filePath}`,
  offlineErrorMessage: (asset, _cacheDir, dir) => `${asset.filename} is missing from offline model directory ${dir}. Run "gliomoda download-models" while online.`,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export function selectModelForRoles(roles, { resEncL = false } = {}) {
  const ordered = MODALITIES.filter((m) => roles.includes(m));
  if (!ordered.length) throw new Error('At least one of --t1c, --t2f, --t1n, or --t2w is required.');
  const mode = modeFor(ordered);
  if (resEncL) {
    if (ordered.length !== 4) throw new Error('--res-enc-l requires all four sequences (t1c, t2f, t1n, t2w).');
    return modelById('t1c-t2f-t1n-t2w_ResEncL');
  }
  const exact = MODELS.find((m) => m.id === mode);
  if (exact) return exact;
  // GlioMODA ships 11 PlainConvUNet combinations; if an unshipped 3-seq subset (e.g. t1c+t2f+t1n)
  // is supplied, pick the largest matching subset model cleanly.
  const candidates = MODELS
    .filter((m) => !m.id.endsWith('_ResEncL') && m.channels.every((c) => ordered.includes(c)))
    .sort((a, b) => b.channels.length - a.channels.length);
  if (candidates.length) return candidates[0];
  throw new Error(`GlioMODA has no model for sequence combination: ${mode}.`);
}

export async function downloadModels({ cacheDir = defaultCacheDir(), all = false, onProgress = () => {}, signal } = {}) {
  const list = all ? MODELS : BUNDLED_MODELS;
  const paths = [];
  for (const asset of list) {
    paths.push(await MODEL_CACHE.ensureAsset(asset, { cacheDir, offline: false, onProgress, signal }));
  }
  const preprocessPaths = await downloadPreprocessAssets({ cacheDir, onProgress, signal });
  return { cacheDir: resolve(cacheDir), assets: [...paths, ...preprocessPaths] };
}

export async function checkInstallation({ cacheDir = defaultCacheDir(), threads } = {}) {
  const intraOpNumThreads = threads || Math.max(1, availableParallelism());
  const { onnxRuntime } = await probeOnnxRuntime(ort, {
    sessionOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  const dir = resolve(cacheDir);
  const models = [];
  for (const asset of BUNDLED_MODELS) {
    let ok = false;
    let errorMessage = null;
    try {
      ok = await MODEL_CACHE.verifyAsset(join(dir, asset.filename), asset);
    } catch (error) {
      ok = false;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    models.push({ id: asset.id, filename: asset.filename, present: ok, ...(errorMessage ? { error: errorMessage } : {}) });
  }
  const preprocessAssets = await checkPreprocessAssets({ cacheDir: dir });
  const preprocessRuntimes = await checkPreprocessRuntimes();
  const ok = models.every((m) => m.present)
    && preprocessAssets.every((a) => a.present)
    && preprocessRuntimes.every((r) => r.present);
  return {
    ok,
    app: 'gliomoda',
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    onnxRuntime,
    platform: process.platform,
    arch: process.arch,
    threads: intraOpNumThreads,
    cacheDir: dir,
    models,
    preprocessAssets,
    preprocessRuntimes,
  };
}

const ROLE_LABELS = Object.freeze({
  t1c: 'T1c',
  t2f: 'FLAIR',
  t1n: 'T1',
  t2w: 'T2',
});

async function loadNifti(filePath, role) {
  const label = ROLE_LABELS[role] ?? String(role || 'input').toUpperCase();
  let raw;
  try {
    raw = await readFile(resolve(filePath));
  } catch (error) {
    const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'read error';
    throw new Error(`${label}: could not read input file (${code}).`);
  }
  return readNativeNiftiNode(raw, label);
}

export async function runGlioModa({
  inputs,
  outputDir,
  mirror = true,
  resEncL = false,
  preprocess = 'auto',
  skullStrip = 'synthstrip',
  sequences = 'auto',
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
}) {
  if (!outputDir) throw new Error('An output directory is required.');
  validatePreprocessMode(preprocess);
  validateSkullStripMethod(skullStrip);
  const requestedSequences = validateSequencesOption(sequences);
  const supplied = Object.entries(inputs || {}).filter(([, p]) => Boolean(p));
  if (!supplied.length) throw new Error('At least one input sequence (t1c, t2f, t1n, or t2w) is required.');
  const roles = supplied.map(([role]) => role);
  assertRequestedSequences(roles, requestedSequences);
  const model = selectModelForRoles(roles, { resEncL });
  const destDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(destDir, { overwrite: true, tool: 'gliomoda' });

  try {
    const volumes = {};
    for (const [role, filePath] of supplied) {
      if (!model.channels.includes(role)) continue;
      volumes[role] = await loadNifti(filePath, role);
    }

    const modelPath = await MODEL_CACHE.ensureAsset(model, { cacheDir, offline, onProgress, signal });
    const numThreads = threads || Math.max(1, availableParallelism());
    const started = performance.now();

    const prep = await preprocessForBratsNode({
      volumes,
      roles: model.channels,
      mode: preprocess,
      skullStrip,
      threads: numThreads,
      cacheDir,
      offline,
      onProgress: (_frac, message) => {
        if (message) onProgress(message);
      },
      onLog: (message) => onProgress(message),
      signal,
    });

    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: numThreads,
      interOpNumThreads: 1,
    });

    let seg;
    try {
      const inputName = session.inputNames[0];
      const outputName = session.outputNames[0];
      seg = await segmentGlioma({
        volumes: prep.volumes,
        model,
        mirror,
        returnProbabilities: prep.preprocessed,
        signal,
        runPatch: async (patchData) => {
          const tensor = new ort.Tensor('float32', patchData, [1, model.channels.length, ...model.patch]);
          const outputs = await session.run({ [inputName]: tensor });
          const out = outputs[outputName];
          const copy = new Float32Array(out.data);
          tensor.dispose();
          out.dispose();
          return copy;
        },
        onPatch: (done, total) => onProgress(`Pass ${done}/${total}`),
      });
    } finally {
      await session.release();
    }

    if (prep.preprocessed) onProgress('Mapping segmentation probabilities to native grid…');
    const finalized = await finalizeGlioModaSegmentation({
      seg,
      prep,
      model,
      backprojectProbabilities: backprojectProbabilitiesNode,
      signal,
    });

    const label = caseName(supplied.map(([, p]) => basename(p)));
    const results = segmentationResults(finalized, label);

    const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const summary = {
      model: model.id,
      sequences: model.channels,
      requested_sequences: requestedSequences,
      channels: model.channels,
      mirror,
      preprocessed: prep.preprocessed,
      centre_sequence: prep.centreRole,
      skull_strip_method: prep.qc.skull_strip_method,
      output_grid: prep.qc.output_grid,
      ...(prep.preprocessed
        ? {
          brain_volume_ml: prep.qc.brain_volume_ml,
          registration: prep.qc.registration,
        }
        : prep.qc.registration
          ? { registration: prep.qc.registration }
          : {}),
      warnings: prep.qc.warnings,
      notices: prep.qc.notices,
      whole_tumour_ml: Number((results.rows.find((r) => r.id === 'WT')?.ml ?? 0).toFixed(3)),
      tumour_core_ml: Number((results.rows.find((r) => r.id === 'TC')?.ml ?? 0).toFixed(3)),
      enhancing_tumour_ml: Number((results.rows.find((r) => r.id === 'ET')?.ml ?? 0).toFixed(3)),
      elapsed_seconds: elapsedSeconds,
    };

    const segName = `${results.segmentation.name}.gz`;
    const brainName = results.brainMask ? `${results.brainMask.name}.gz` : null;
    const tableName = results.table.name;
    const qcName = 'qc-report.json';
    await outputClaim.publish([
      { name: segName, data: gzipSync(results.segmentation.bytes) },
      ...(brainName ? [{ name: brainName, data: gzipSync(results.brainMask.bytes) }] : []),
      { name: tableName, data: Buffer.from(results.table.text, 'utf8') },
      { name: qcName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') },
    ]);

    const segPath = join(destDir, segName);
    const brainPath = brainName ? join(destDir, brainName) : null;
    const tablePath = join(destDir, tableName);
    const qcPath = join(destDir, qcName);

    const artifacts = [
      { role: 'segmentation', path: segPath, mediaType: 'application/gzip' },
      ...(brainPath ? [{ role: 'brain_mask', path: brainPath, mediaType: 'application/gzip' }] : []),
      { role: 'volumes', path: tablePath, mediaType: 'text/tab-separated-values' },
      { role: 'qc-report', path: qcPath, mediaType: 'application/json' },
    ];

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(dirname(resolvedReport), { recursive: true });
      const report = {
        schemaVersion: 1,
        app: 'gliomoda',
        operation: 'segment',
        parameters: { mirror, resEncL, preprocess, skullStrip, sequences: requestedSequences, threads: numThreads },
        summary,
        artifacts,
      };
      await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    const files = [segPath, ...(brainPath ? [brainPath] : []), tablePath, qcPath];
    return { outputDir: destDir, files, summary };
  } finally {
    await outputClaim.release();
  }
}
