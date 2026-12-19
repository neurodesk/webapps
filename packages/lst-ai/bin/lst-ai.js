#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// Disable ONNX Runtime telemetry before importing node.js.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const { checkInstallation, downloadModels, segment } = await import('../src/node.js');

const HELP = `Usage: lst-ai --t1 T1.nii[.gz] --flair FLAIR.nii[.gz] --output OUTPUT_DIR [options]
       lst-ai T1.nii[.gz] FLAIR.nii[.gz] OUTPUT_DIR [options]
       lst-ai download-models [--include-synthseg] [--cache-dir DIR]
       lst-ai self-check

Segments and labels multiple sclerosis lesions from paired T1-weighted and FLAIR
NIfTI scans using LST-AI (CompImg/LST-AI v2.0.0-data), on the CPU.
Writes native-FLAIR-space lesion mask, McDonald anatomical region mask, ensemble
probability map, summary CSVs and a per-lesion TSV table.

Options:
  --t1 FILE                  T1-weighted NIfTI image (.nii or .nii.gz)
  --flair FILE               FLAIR NIfTI image (.nii or .nii.gz)
  --output DIR               New or empty output directory
  --mode ensemble|fast       3-model ensemble (default) or fast single model (mdlB)
  --annotate atlas|synthseg|none
                             McDonald lesion region annotation: MNI atlas (default,
                             instant), SynthSeg subject anatomy, or none
  --stripped                 Inputs are already skull-stripped (skip SynthStrip)
  --threshold FLOAT          Probability threshold (default 0.5)
  --lesion-threshold MM3     Minimum lesion volume in mm^3 (default 0)
  --probability-map          Also write per-model probability maps (mdlA/B/C)
  --threads N                ONNX Runtime threads (default SLURM_CPUS_PER_TASK or all cores)
  --cache-dir DIR            Model directory (default NEURODESK_LST_AI_MODEL_DIR or
                             ~/.cache/neurodesk/lst-ai/<model set>)
  --offline                  Never download; fail if a model file is missing
  -h, --help                 Show this help

Models download once and are SHA-256 checked on every load. DICOM input and
interactive mask editing are available in the web app.`;

const reportProgress = () => {
  let previous;
  return (fraction, message) => {
    if (!message || message === previous) return;
    previous = message;
    const percent = Number.isFinite(fraction) ? `${Math.round(fraction * 100)}%`.padStart(4) : '    ';
    process.stderr.write(`${percent} ${message}\n`);
  };
};

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      t1: { type: 'string' },
      flair: { type: 'string' },
      output: { type: 'string', short: 'o' },
      mode: { type: 'string' },
      annotate: { type: 'string' },
      'segment-only': { type: 'boolean' },
      stripped: { type: 'boolean' },
      threshold: { type: 'string' },
      'lesion-threshold': { type: 'string' },
      'probability-map': { type: 'boolean' },
      'include-synthseg': { type: 'boolean' },
      threads: { type: 'string' },
      'cache-dir': { type: 'string' },
      offline: { type: 'boolean' },
      report: { type: 'string' },
    },
  });
  const [command] = positionals;
  if (values.help) {
    console.log(HELP);
  } else if (command === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check does not accept arguments.');
    console.log(JSON.stringify(await checkInstallation()));
  } else if (command === 'download-models') {
    if (positionals.length !== 1) throw new Error('download-models does not accept positional arguments.');
    const onProgress = reportProgress();
    const models = await downloadModels({
      cacheDir: values['cache-dir'],
      offline: values.offline,
      includeSynthseg: Boolean(values['include-synthseg']),
      onProgress: (message) => onProgress(undefined, message),
    });
    console.log(`${models.count} model files verified in ${models.directory}`);
  } else {
    const t1 = values.t1 ?? positionals[0];
    const flair = values.flair ?? positionals[1];
    const output = values.output ?? positionals[2];
    if (!t1 || !flair || !output) {
      throw new Error('Provide --t1, --flair and --output (or three positional arguments). Use --help for options.');
    }
    const result = await segment({
      t1,
      flair,
      output,
      mode: values.mode ?? 'ensemble',
      annotate: values['segment-only'] ? 'none' : (values.annotate ?? 'atlas'),
      skullStripped: Boolean(values.stripped),
      threshold: values.threshold ?? 0.5,
      lesionThreshold: values['lesion-threshold'] ?? 0,
      probabilityMaps: Boolean(values['probability-map']),
      threads: values.threads,
      cacheDir: values['cache-dir'],
      offline: values.offline,
      onProgress: reportProgress(),
    });
    if (values.report) {
      const artifacts = [];
      if (result.files?.mask) artifacts.push({ role: 'mask', path: join(result.output, result.files.mask) });
      if (result.files?.annotated) artifacts.push({ role: 'annotated', path: join(result.output, result.files.annotated) });
      if (result.files?.probability) artifacts.push({ role: 'probability', path: join(result.output, result.files.probability) });
      await writeFile(resolve(values.report), `${JSON.stringify({
        schemaVersion: 1,
        app: 'lst-ai',
        operation: 'segment',
        artifacts,
        metrics: { count: result.count, totalMl: result.totalMl, maskVoxels: result.maskVoxels, regions: result.regions },
      }, null, 2)}\n`);
    }
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
