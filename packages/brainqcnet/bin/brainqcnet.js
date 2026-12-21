#!/usr/bin/env node
import { parseArgs } from 'node:util';

process.env.ORT_DISABLE_TELEMETRY = '1';

const HELP = `Usage: brainqcnet INPUT.nii[.gz] OUTPUT_DIR [options]
       brainqcnet download-models [--cache-dir PATH] [--offline]
       brainqcnet self-check [--cache-dir PATH]

Detect motion and image artifacts in a 3D T1-weighted MRI with BrainQCNet (ResNet-152).

Options:
  --method NAME       percentage (default), mean, or median
  --areas N           Local regions per axis (1..10, default: 3)
  --batch-size N      Slices per ONNX inference batch (1..64, default: 8)
  --threads N         ONNX Runtime CPU intra-op threads (1..64)
  --cache-dir PATH    Verified model cache directory (default: NEURODESK_BRAINQCNET_MODEL_DIR)
  --offline           Refuse network downloads and require verified local model
  --report FILE       Write structured JSON artifact report
  -h, --help          Show this help`;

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

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      method: { type: 'string' },
      areas: { type: 'string' },
      'batch-size': { type: 'string' },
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
    if (positionals.length !== 2) {
      throw new Error('Provide INPUT.nii[.gz] OUTPUT_DIR (or "self-check" / "download-models").');
    }
    const [input, output] = positionals;
    const method = values.method ?? 'percentage';
    if (!['percentage', 'mean', 'median'].includes(method)) {
      throw new Error(`Unknown --method "${method}"; expected percentage, mean, or median.`);
    }
    const areas = values.areas !== undefined ? parseIntOpt(values.areas, 'areas', 1, 10) : 3;
    const batchSize = values['batch-size'] !== undefined ? parseIntOpt(values['batch-size'], 'batch-size', 1, 64) : 8;
    const threads = values.threads !== undefined ? parseIntOpt(values.threads, 'threads', 1, 64) : undefined;
    report = await nodeMod.analyzeBrainQCNet({
      input,
      output,
      method,
      areas,
      batchSize,
      threads,
      ...(values['cache-dir'] !== undefined ? { cacheDir: values['cache-dir'] } : {}),
      ...(values.offline ? { offline: true } : {}),
      reportPath: values.report,
      onProgress: (line) => console.error(line),
    });
  }

  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? `${error.code}: ` : '';
  console.error(`${code}${error?.message ?? error}`);
  process.exit(1);
}
