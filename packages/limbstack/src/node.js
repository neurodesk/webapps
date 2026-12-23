import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { claimOutputDir } from '@neurodesk/node-drivers/output-dir';
import { classifyStudy } from './classify.js';
import { resampleVolumeToGrid } from './geometry.js';
import { formatMetricsTable } from './metrics.js';
import { parseNiftiBuffer, writeNiftiBuffer } from './nifti.js';
import { runLimbStackPipeline } from './pipeline.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

export const LIMBSTACK_VERSION = pkg.version;

const VALID_BODY_PARTS = new Set(['leg', 'thigh', 'arm']);
const VALID_BLEND_MODES = new Set(['linear', 'upper', 'lower']);
const VALID_BODY_MASK_MODES = new Set(['auto', 'generate', 'none']);
const VALID_LABEL_SCHEMES = new Set(['auto', 'generic', 'workshop-leg']);

function cliError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export async function checkInstallation() {
  return {
    ok: true,
    app: 'limbstack',
    executable: process.execPath,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    version: LIMBSTACK_VERSION,
    offline: true,
    models: [],
  };
}

async function loadInputVolume(filePath, syntheticName, roleHint) {
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch (err) {
    throw cliError('INPUT_NOT_FOUND', `Failed to read input "${filePath}": ${err.message}`);
  }
  const volume = parseNiftiBuffer(bytes);
  return {
    name: syntheticName || basename(filePath),
    roleHint,
    volume,
    sidecar: null,
  };
}

function summarizeVolume(vol) {
  if (!vol) return null;
  let nonzero = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < vol.data.length; i++) {
    const v = vol.data[i];
    if (!Number.isFinite(v)) continue;
    if (v !== 0) nonzero++;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    dims: vol.dims,
    nonzeroVoxels: nonzero,
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 0,
  };
}

export async function runLimbStack({
  slab1,
  slab2 = null,
  slab3 = null,
  uteE1 = null,
  uteE2 = null,
  segmentation = null,
  extraInputs = [],
  outputDir,
  bodyPart = 'leg',
  blendMode = 'linear',
  bodyMaskMode = 'auto',
  bodyMaskThreshold = 0.25,
  labelScheme = 'auto',
  reportPath = null,
  onLog = () => {},
} = {}) {
  if (!slab1) {
    throw cliError('MISSING_INPUT', 'A primary limb MRI slab (--slab1 or positional input) is required.');
  }
  if (!outputDir) {
    throw cliError('MISSING_OUTPUT', 'An output directory is required.');
  }
  if (!VALID_BODY_PARTS.has(bodyPart)) {
    throw cliError('INVALID_ARGS', `Invalid bodyPart "${bodyPart}" (expected leg, thigh, or arm).`);
  }
  if (!VALID_BLEND_MODES.has(blendMode)) {
    throw cliError('INVALID_ARGS', `Invalid blendMode "${blendMode}" (expected linear, upper, or lower).`);
  }
  if (!VALID_BODY_MASK_MODES.has(bodyMaskMode)) {
    throw cliError('INVALID_ARGS', `Invalid bodyMaskMode "${bodyMaskMode}" (expected auto, generate, or none).`);
  }
  if (!VALID_LABEL_SCHEMES.has(labelScheme)) {
    throw cliError('INVALID_ARGS', `Invalid labelScheme "${labelScheme}" (expected auto, generic, or workshop-leg).`);
  }

  const outDir = resolve(outputDir);
  const outputClaim = await claimOutputDir(outDir, { overwrite: true, tool: 'limbstack' });

  try {
    const items = [];
    items.push(await loadInputVolume(resolve(slab1), 'fse_slab1.nii.gz', 'fse'));
    if (slab2) items.push(await loadInputVolume(resolve(slab2), 'fse_slab2.nii.gz', 'fse'));
    if (slab3) items.push(await loadInputVolume(resolve(slab3), 'fse_slab3.nii.gz', 'fse'));
    if (uteE1) items.push(await loadInputVolume(resolve(uteE1), 'ute_e1.nii.gz', 'ute'));
    if (uteE2) items.push(await loadInputVolume(resolve(uteE2), 'ute_e2.nii.gz', 'ute'));
    if (segmentation) items.push(await loadInputVolume(resolve(segmentation), 'segmentation.nii.gz', 'segmentation'));
    for (const extraPath of extraInputs) {
      items.push(await loadInputVolume(resolve(extraPath), basename(extraPath), null));
    }

    const study = classifyStudy(items, []);
    if (study.counts.fse === 0 && study.counts.utePairs === 0) {
      throw cliError('INVALID_STUDY', 'No processable FSE or dual-echo UTE limb MRI volumes were found.');
    }

    const results = await runLimbStackPipeline(study, {
      bodyPart,
      blendMode,
      bodyMaskMode,
      bodyMaskThreshold,
      registrationMode: 'none',
      runSegmentation: false,
      labelScheme,
      runTractography: false,
      onLog,
    });

    const entries = [];
    const artifacts = [];

    if (results.fseNative) {
      const buf = writeNiftiBuffer({
        dims: results.fseNative.dims,
        affine: results.fseNative.affine,
        data: results.fseNative.data,
        datatype: 'float32',
        description: 'LimbStack FSE stitched',
        compress: true,
      });
      entries.push({ name: 'fse-stitched.nii.gz', data: buf });
      artifacts.push({ role: 'fse-stitched', path: join(outDir, 'fse-stitched.nii.gz'), mediaType: 'application/gzip' });
    }

    if (results.fseResampled) {
      const buf = writeNiftiBuffer({
        dims: results.fseResampled.dims,
        affine: results.fseResampled.affine,
        data: results.fseResampled.data,
        datatype: 'float32',
        description: 'LimbStack FSE resampled',
        compress: true,
      });
      entries.push({ name: 'fse-resampled.nii.gz', data: buf });
      artifacts.push({ role: 'fse-resampled', path: join(outDir, 'fse-resampled.nii.gz'), mediaType: 'application/gzip' });
    }

    let bodyMaskOnNative = results.bodyMask;
    if (results.bodyMask && results.fseNative) {
      const sameDims = results.bodyMask.dims[0] === results.fseNative.dims[0]
        && results.bodyMask.dims[1] === results.fseNative.dims[1]
        && results.bodyMask.dims[2] === results.fseNative.dims[2];
      if (!sameDims) {
        bodyMaskOnNative = resampleVolumeToGrid(
          results.bodyMask,
          { dims: results.fseNative.dims.slice(0, 3), affine: results.fseNative.affine },
          { interpolation: 'nearest' },
        );
      }
    }
    if (bodyMaskOnNative) {
      const binaryData = new Uint8Array(bodyMaskOnNative.data.length);
      for (let i = 0; i < bodyMaskOnNative.data.length; i++) {
        binaryData[i] = bodyMaskOnNative.data[i] > 0.5 ? 1 : 0;
      }
      const buf = writeNiftiBuffer({
        dims: bodyMaskOnNative.dims,
        affine: bodyMaskOnNative.affine,
        data: binaryData,
        datatype: 'uint8',
        description: 'LimbStack limb body mask',
        compress: true,
      });
      entries.push({ name: 'body-mask.nii.gz', data: buf });
      artifacts.push({ role: 'body-mask', path: join(outDir, 'body-mask.nii.gz'), mediaType: 'application/gzip' });
    }

    if (results.uteDes) {
      const buf = writeNiftiBuffer({
        dims: results.uteDes.dims,
        affine: results.uteDes.affine,
        data: results.uteDes.data,
        datatype: 'float32',
        description: 'LimbStack UTE dES',
        compress: true,
      });
      entries.push({ name: 'ute-des.nii.gz', data: buf });
      artifacts.push({ role: 'ute-des', path: join(outDir, 'ute-des.nii.gz'), mediaType: 'application/gzip' });
    }

    if (results.metrics.length > 0) {
      entries.push({ name: 'metrics.csv', data: Buffer.from(formatMetricsTable(results.metrics, ','), 'utf8') });
      artifacts.push({ role: 'metrics', path: join(outDir, 'metrics.csv'), mediaType: 'text/csv' });
    }

    const summary = {
      app: 'limbstack',
      version: LIMBSTACK_VERSION,
      bodyPart,
      blendMode,
      bodyMaskMode,
      bodyMaskSource: results.bodyMaskSource,
      stacksProcessed: study.stacks.length,
      fseSeams: results.fseSeams,
      fseStitched: summarizeVolume(results.fseNative),
      bodyMask: summarizeVolume(bodyMaskOnNative),
      uteDes: summarizeVolume(results.uteDes),
      roiCount: results.metrics.length,
      metrics: results.metrics,
      warnings: results.warnings,
    };
    entries.push({ name: 'qc-report.json', data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, 'utf8') });
    artifacts.push({ role: 'qc-report', path: join(outDir, 'qc-report.json'), mediaType: 'application/json' });

    await outputClaim.publish(entries);

    const report = {
      schemaVersion: 1,
      app: 'limbstack',
      operation: 'process',
      version: LIMBSTACK_VERSION,
      artifacts,
      metrics: {
        stacksProcessed: study.stacks.length,
        fseSlices: results.fseNative ? results.fseNative.dims[2] : 0,
        fseSeams: results.fseSeams.length,
        roiCount: results.metrics.length,
      },
      warnings: results.warnings,
    };

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(resolve(resolvedReport, '..'), { recursive: true });
      await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return { report, summary, results };
  } finally {
    await outputClaim.release();
  }
}
