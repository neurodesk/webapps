// Node.js execution and verified ONNX model cache driver for @neurodesk/aurora.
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
import { DEFAULT_MODEL_ID, MODELS, manifest, modelById } from './models.js';
import { DEFAULT_THRESHOLD, finalizeAuroraSegmentation, segmentMetastasis } from './pipeline.js';
import { segmentationResults, stemName } from './results.js';

process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');

export { DEFAULT_MODEL_ID, MODELS, manifest, modelById };

const MODEL_CACHE = createModelCache({
  app: 'aurora',
  envVar: 'NEURODESK_AURORA_MODEL_DIR',
  assets: [...MODELS, ...PREPROCESS_ASSETS],
  trimEnv: true,
  streamDownload: true,
  checksumErrorMessage: (asset, filePath) => `${asset.filename} failed checksum verification: ${filePath}`,
  offlineErrorMessage: (asset, _cacheDir, dir) => `${asset.filename} is missing from offline model directory ${dir}. Run "aurora download-models" while online.`,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export async function downloadModels({ cacheDir = defaultCacheDir(), onProgress = () => {}, signal } = {}) {
  const paths = [];
  for (const asset of MODELS) {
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
  const bundled = [];
  for (const asset of MODELS) {
    let ok = false;
    let errorMessage = null;
    try {
      ok = await MODEL_CACHE.verifyAsset(join(dir, asset.filename), asset);
    } catch (error) {
      ok = false;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    bundled.push({ id: asset.id, filename: asset.filename, present: ok, ...(errorMessage ? { error: errorMessage } : {}) });
  }
  const preprocessAssets = await checkPreprocessAssets({ cacheDir: dir });
  const preprocessRuntimes = await checkPreprocessRuntimes();
  const ok = bundled.every((m) => m.present)
    && preprocessAssets.every((a) => a.present)
    && preprocessRuntimes.every((r) => r.present);
  return {
    ok,
    app: 'aurora',
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    onnxRuntime,
    platform: process.platform,
    arch: process.arch,
    threads: intraOpNumThreads,
    cacheDir: dir,
    models: bundled,
    preprocessAssets,
    preprocessRuntimes,
  };
}

export async function runAurora({
  t1c,
  outputDir,
  threshold = DEFAULT_THRESHOLD,
  preprocess = 'auto',
  skullStrip = 'synthstrip',
  threads,
  cacheDir = defaultCacheDir(),
  offline = offlineDefault(),
  reportPath = null,
  onProgress = () => {},
  signal,
}) {
  if (!t1c) throw new Error('A 3D T1c NIfTI image is required.');
  if (!outputDir) throw new Error('An output directory is required.');
  validatePreprocessMode(preprocess);
  validateSkullStripMethod(skullStrip);
  const destDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(destDir, { overwrite: true, tool: 'aurora' });

  try {
    let rawBytes;
    try {
      rawBytes = await readFile(resolve(t1c));
    } catch (error) {
      const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'read error';
      throw new Error(`T1c: could not read input file (${code}).`);
    }
    const nativeVolume = readNativeNiftiNode(rawBytes, 'T1c');
    const model = modelById(DEFAULT_MODEL_ID);
    const modelPath = await MODEL_CACHE.ensureAsset(model, { cacheDir, offline, onProgress, signal });

    const numThreads = threads || Math.max(1, availableParallelism());
    const started = performance.now();

    const prep = await preprocessForBratsNode({
      volumes: { t1c: nativeVolume },
      roles: ['t1c'],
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
      seg = await segmentMetastasis({
        volume: prep.volumes.t1c,
        model,
        threshold,
        returnProbabilities: prep.preprocessed,
        signal,
        runPatch: async (patchData) => {
          const tensor = new ort.Tensor('float32', patchData, [1, 1, ...model.patch]);
          const outputs = await session.run({ [inputName]: tensor });
          const out = outputs[outputName];
          const copy = new Float32Array(out.data);
          tensor.dispose();
          out.dispose();
          return copy;
        },
        onPatch: (done, total) => onProgress(`Patch ${done}/${total}`),
      });
    } finally {
      await session.release();
    }

    if (prep.preprocessed) onProgress('Mapping segmentation probabilities to native grid…');
    const finalized = await finalizeAuroraSegmentation({
      seg,
      prep,
      nativeVolume,
      threshold,
      backprojectProbabilities: backprojectProbabilitiesNode,
      signal,
    });

    const caseLabel = stemName(basename(t1c));
    const results = segmentationResults(finalized, caseLabel);

    const elapsedSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const summary = {
      model: model.id,
      threshold,
      preprocessed: prep.preprocessed,
      skull_strip_method: prep.qc.skull_strip_method,
      output_grid: prep.qc.output_grid,
      ...(prep.preprocessed
        ? {
          brain_volume_ml: prep.qc.brain_volume_ml,
          registration: prep.qc.registration,
        }
        : {}),
      warnings: prep.qc.warnings,
      notices: prep.qc.notices,
      lesion_count: results.lesions.length,
      whole_lesion_ml: Number((results.rows.find((r) => r.id === 'WL')?.ml ?? 0).toFixed(3)),
      metastasis_ml: Number((results.rows.find((r) => r.id === 'MET')?.ml ?? 0).toFixed(3)),
      elapsed_seconds: elapsedSeconds,
    };

    const segName = `${results.segmentation.name}.gz`;
    const wholeName = `${results.wholeMask.name}.gz`;
    const metName = `${results.enhancingMask.name}.gz`;
    const brainName = results.brainMask ? `${results.brainMask.name}.gz` : null;
    const tableName = results.table.name;
    const qcName = 'qc-report.json';

    const published = [
      { name: segName, data: gzipSync(results.segmentation.bytes) },
      { name: wholeName, data: gzipSync(results.wholeMask.bytes) },
      { name: metName, data: gzipSync(results.enhancingMask.bytes) },
      ...(brainName ? [{ name: brainName, data: gzipSync(results.brainMask.bytes) }] : []),
      { name: tableName, data: Buffer.from(results.table.text, 'utf8') },
      { name: qcName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') },
    ];
    await outputClaim.publish(published);

    const segPath = join(destDir, segName);
    const wholePath = join(destDir, wholeName);
    const metPath = join(destDir, metName);
    const brainPath = brainName ? join(destDir, brainName) : null;
    const tablePath = join(destDir, tableName);
    const qcPath = join(destDir, qcName);

    const artifacts = [
      { role: 'segmentation', path: segPath, mediaType: 'application/gzip' },
      { role: 'whole_mask', path: wholePath, mediaType: 'application/gzip' },
      { role: 'metastasis_mask', path: metPath, mediaType: 'application/gzip' },
      ...(brainPath ? [{ role: 'brain_mask', path: brainPath, mediaType: 'application/gzip' }] : []),
      { role: 'volumes', path: tablePath, mediaType: 'text/tab-separated-values' },
      { role: 'qc-report', path: qcPath, mediaType: 'application/json' },
    ];

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(dirname(resolvedReport), { recursive: true });
      const report = {
        schemaVersion: 1,
        app: 'aurora',
        operation: 'segment',
        parameters: { threshold, preprocess, skullStrip, threads: numThreads },
        summary,
        artifacts,
      };
      await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    const files = [segPath, wholePath, metPath, ...(brainPath ? [brainPath] : []), tablePath, qcPath];
    return { outputDir: destDir, files, summary };
  } finally {
    await outputClaim.release();
  }
}
