#!/usr/bin/env node
import { parseArgs } from 'node:util';

process.env.ORT_DISABLE_TELEMETRY = '1';

const HELP = `Usage: aria-report OUTPUT_DIR [--hemo FILE] [--flair FILE] [options]
       aria-report download-models [--cache-dir PATH] [--offline]
       aria-report self-check [--cache-dir PATH]

Automated ARIA-E (FLAIR) and ARIA-H (SHIVA-CMB v5 T2*-GRE/SWI) monitoring and FDA/Barkhof reporting.

Options:
  --hemo FILE                 Follow-up T2*-GRE or SWI magnitude NIfTI
  --baseline-hemo FILE        Optional baseline T2*-GRE or SWI NIfTI
  --flair FILE                Follow-up T2-FLAIR NIfTI
  --baseline-flair FILE       Optional baseline T2-FLAIR NIfTI
  --reference-label NAME      leqembi (default) or kisunla
  --cmb-folds N               SHIVA-CMB folds to average: 1 (default), 3, or 5
  --cmb-threshold FLOAT       Microhemorrhage probability threshold (0.1..0.95, default: 0.5)
  --aria-e-z-threshold FLOAT  Longitudinal FLAIR Z-score threshold (1.5..5.0, default: 2.5)
  --use-flames-wmh            Run FLAMeS white-matter lesion filter on FLAIR
  --no-mni                    Skip MNI ICBM152 anatomical localization
  --threads N                 ONNX Runtime CPU intra-op threads (1..64)
  --cache-dir PATH            Verified model cache directory (default: NEURODESK_ARIA_REPORT_MODEL_DIR)
  --offline                   Refuse network downloads and require verified local models
  --report FILE               Write structured JSON artifact report
  -h, --help                  Show this help`;

function parseIntOpt(raw, flag, min, max) {
  const trimmed = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`--${flag} must be an integer between ${min} and ${max} (got "${raw}").`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`--${flag} must be between ${min} and ${max} (got ${n}).`);
  }
  return n;
}

function parseFloatOpt(raw, flag, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`--${flag} must be a number between ${min} and ${max} (got "${raw}").`);
  }
  return n;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      hemo: { type: 'string' },
      'baseline-hemo': { type: 'string' },
      flair: { type: 'string' },
      'baseline-flair': { type: 'string' },
      'reference-label': { type: 'string' },
      'cmb-folds': { type: 'string' },
      'cmb-threshold': { type: 'string' },
      'aria-e-z-threshold': { type: 'string' },
      'use-flames-wmh': { type: 'boolean' },
      'no-mni': { type: 'boolean' },
      threads: { type: 'string' },
      'cache-dir': { type: 'string' },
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
      ...(values.offline ? { offline: true } : {}),
      onProgress: (line) => console.error(line),
    });
  } else {
    if (positionals.length !== 1) {
      throw new Error('Provide OUTPUT_DIR with --hemo and/or --flair (or "self-check" / "download-models").');
    }
    const [output] = positionals;
    const cmbFolds = values['cmb-folds'] !== undefined ? parseIntOpt(values['cmb-folds'], 'cmb-folds', 1, 5) : 1;
    const cmbThreshold = values['cmb-threshold'] !== undefined ? parseFloatOpt(values['cmb-threshold'], 'cmb-threshold', 0.1, 0.95) : 0.5;
    const ariaEZThreshold = values['aria-e-z-threshold'] !== undefined ? parseFloatOpt(values['aria-e-z-threshold'], 'aria-e-z-threshold', 1.5, 5.0) : 2.5;
    const threads = values.threads !== undefined ? parseIntOpt(values.threads, 'threads', 1, 64) : undefined;
    report = await nodeMod.analyzeAriaReport({
      output,
      hemo: values.hemo ?? null,
      baselineHemo: values['baseline-hemo'] ?? null,
      flair: values.flair ?? null,
      baselineFlair: values['baseline-flair'] ?? null,
      referenceLabel: values['reference-label'] ?? 'leqembi',
      cmbFolds,
      cmbThreshold,
      ariaEZThreshold,
      useFlamesWmh: Boolean(values['use-flames-wmh']),
      computeMniLocation: !values['no-mni'],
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
