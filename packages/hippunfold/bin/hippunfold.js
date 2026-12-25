#!/usr/bin/env node
import { parseArgs } from 'node:util';

process.env.ORT_DISABLE_TELEMETRY = '1';

const HELP = `Usage: hippunfold INPUT.nii[.gz] OUTPUT_DIR [options]
       hippunfold download-models [--cache-dir PATH] [--all-folds] [--offline]
       hippunfold self-check [--cache-dir PATH]

HippUnfold v2.4.1 hippocampal unfolding, surfaces, morphometry, and subfield segmentation.

Options:
  --model NAME               Segmentation model: t1w (default), t2w, or synthseg
  --template-contrast NAME   CITI168 registration template: T1w or T2w
  --hemispheres SPEC         both (default), L, or R
  --density NAME             Surface mesh vertex density: 512, 2k, 8k (default), or 18k
  --folds N                  1 (default, best fold) or 5 (5-fold ensemble)
  --no-n4                    Skip N4 bias field correction
  --no-shape-injection       Skip template shape injection
  --no-unfold-reg            Skip 2D unfolded SyN atlas registration
  --include-dentate          Also reconstruct dentate gyrus surfaces
  --threads N                ONNX Runtime CPU intra-op threads (1..64)
  --cache-dir PATH           Verified asset cache directory (default: NEURODESK_HIPPUNFOLD_MODEL_DIR)
  --all-folds                Download all 15 folds during download-models
  --offline                  Refuse network downloads and require verified local assets
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

function parseIntOpt(raw, flag, min, max) {
  const trimmed = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`--${flag} must be an integer between ${min} and ${max}.`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`--${flag} must be between ${min} and ${max}.`);
  return n;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      model: { type: 'string' },
      'template-contrast': { type: 'string' },
      hemispheres: { type: 'string' },
      density: { type: 'string' },
      folds: { type: 'string' },
      'no-n4': { type: 'boolean' },
      'no-shape-injection': { type: 'boolean' },
      'no-unfold-reg': { type: 'boolean' },
      'include-dentate': { type: 'boolean' },
      threads: { type: 'string' },
      'cache-dir': { type: 'string' },
      'all-folds': { type: 'boolean' },
      offline: { type: 'boolean' },
      report: { type: 'string' },
    },
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const [command] = positionals;
  const nodeMod = await import('../src/node.js');
  let report;

  if (command === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check takes no extra arguments.');
    report = await nodeMod.checkInstallation({
      ...(values['cache-dir'] !== undefined ? { cacheDir: values['cache-dir'] } : {}),
    });
  } else if (command === 'download-models') {
    if (positionals.length !== 1) throw new Error('download-models takes no extra arguments.');
    report = await nodeMod.downloadModels({
      ...(values['cache-dir'] !== undefined ? { cacheDir: values['cache-dir'] } : {}),
      allFolds: Boolean(values['all-folds']),
      ...(values.offline ? { offline: true } : {}),
      onProgress: (line) => console.error(line),
    });
  } else {
    if (positionals.length !== 2) {
      throw new Error('Provide INPUT.nii[.gz] OUTPUT_DIR (or "self-check" / "download-models").');
    }
    const [input, output] = positionals;
    const folds = values.folds !== undefined ? parseIntOpt(values.folds, 'folds', 1, 5) : 1;
    const threads = values.threads !== undefined ? parseIntOpt(values.threads, 'threads', 1, 64) : undefined;
    report = await nodeMod.unfoldHippocampus({
      input,
      output,
      model: values.model ?? 't1w',
      templateContrast: values['template-contrast'] ?? null,
      hemispheres: values.hemispheres ?? 'both',
      density: values.density ?? '8k',
      folds,
      runN4: !values['no-n4'],
      shapeInjection: !values['no-shape-injection'],
      unfoldReg: !values['no-unfold-reg'],
      includeDentate: Boolean(values['include-dentate']),
      threads,
      ...(values['cache-dir'] !== undefined ? { cacheDir: values['cache-dir'] } : {}),
      ...(values.offline ? { offline: true } : {}),
      reportPath: values.report ?? null,
      onProgress: (line) => console.error(line),
    });
  }

  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? `${error.code}: ` : '';
  console.error(`${code}${error?.message ?? error}`);
  process.exit(1);
}
