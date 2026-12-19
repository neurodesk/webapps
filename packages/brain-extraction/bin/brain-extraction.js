#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// ONNX Runtime's Linux build otherwise writes a telemetry device ID under ~/.cache/Microsoft.
// It reads the variable when its library loads, so node.js is imported afterwards.
process.env.ORT_DISABLE_TELEMETRY ??= '1';
const { checkInstallation, downloadModels, extract } = await import('../src/node.js');

const HELP = `Usage: brain-extraction INPUT.nii[.gz] OUTPUT_DIR [options]
       brain-extraction download-models [--cache-dir DIR]
       brain-extraction self-check

Extracts the brain from one head NIfTI image on the CPU. Writes
INPUT_METHOD_brain.nii and INPUT_METHOD_mask.nii on the input grid, the files
the brain extraction web app downloads.

Options:
  --method NAME                synthstrip (default), bet or mindgrab
  --fractional-intensity F     BET threshold from 0 to 1 (default 0.5); lower
                               values give larger masks
  --no-csf                     SynthStrip only: leave the CSF around the brain out
                               of the mask (mri_synthstrip --no-csf). Writes
                               INPUT_synthstrip-nocsf_brain.nii and _mask.nii
  --threads N                  SynthStrip ONNX Runtime threads (default
                               SLURM_CPUS_PER_TASK or all cores)
  --cache-dir DIR              Model directory (default
                               NEURODESK_BRAIN_EXTRACTION_MODEL_DIR or
                               ~/.cache/neurodesk/brain-extraction/<model set>)
  --offline                    Never download; fail if the model is missing
  -h, --help                   Show this help

OUTPUT_DIR must be new or empty. Each SynthStrip model (with and without CSF)
downloads once and is SHA-256 checked on every load. BET needs no model, and
MindGrab's weights are part of its WebAssembly module. MindGrab runs the web
app's CPU backend on all logical cores and needs about 2.6 GB of memory. DICOM
input and mask editing are available in the web app only.`;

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
      method: { type: 'string' },
      'fractional-intensity': { type: 'string' },
      threads: { type: 'string' },
      'no-csf': { type: 'boolean' },
      'cache-dir': { type: 'string' },
      offline: { type: 'boolean' },
      report: { type: 'string' },
    },
  });
  const [command] = positionals;
  const allowOnly = (allowed) => {
    const ignored = Object.keys(values).find((name) => !allowed.includes(name));
    if (ignored) throw new Error(`${command} does not accept --${ignored}.`);
  };
  if (values.help) {
    console.log(HELP);
  } else if (command === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check does not accept arguments.');
    allowOnly([]);
    console.log(JSON.stringify(await checkInstallation()));
  } else if (command === 'download-models') {
    if (positionals.length !== 1) throw new Error('download-models does not accept positional arguments.');
    allowOnly(['cache-dir', 'offline']);
    const onProgress = reportProgress();
    const models = await downloadModels({
      cacheDir: values['cache-dir'],
      offline: values.offline,
      onProgress: (message) => onProgress(undefined, message),
    });
    console.log(`${models.count} model files verified in ${models.directory}`);
  } else {
    if (positionals.length !== 2) throw new Error('Provide an input image and a new output directory. Use --help for options.');
    const result = await extract({
      input: positionals[0],
      output: positionals[1],
      method: values.method,
      fractionalIntensity: values['fractional-intensity'],
      threads: values.threads,
      noCsf: values['no-csf'],
      cacheDir: values['cache-dir'],
      offline: values.offline,
      onProgress: reportProgress(),
    });
    if (values.report) {
      const [brainFile, maskFile] = result.files;
      await writeFile(resolve(values.report), `${JSON.stringify({
        schemaVersion: 1,
        app: 'brain-extraction',
        operation: 'extract',
        artifacts: [
          { role: 'brain', path: join(result.output, brainFile) },
          { role: 'mask', path: join(result.output, maskFile) },
        ],
        metrics: { maskVoxels: result.maskVoxels, provenance: result.provenance },
      }, null, 2)}\n`);
    }
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
