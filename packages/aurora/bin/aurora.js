#!/usr/bin/env node
import { parseArgs } from 'node:util';
import packageJson from '../package.json' with { type: 'json' };
import { checkInstallation, defaultCacheDir, downloadModels, runAurora } from '../src/node.js';

const USAGE = `AURORA ${packageJson.version} — BrainLes brain metastasis segmentation (native or BraTS/SRI24 T1c)

Usage:
  aurora <t1c.nii.gz> <output_dir> [options]
  aurora download-models [--cache-dir DIR]
  aurora self-check [--cache-dir DIR]

Options:
  --preprocess <mode>     Preprocessing mode: auto (default), always, never
  --skull-strip <method>  Brain extraction: synthstrip (default), bet, mindgrab, none
  --threshold <num>       Sigmoid probability threshold (0.05..0.95, default: 0.5)
  --threads <n>           CPU threads for ONNX Runtime
  --cache-dir <dir>       Verified model cache directory
  --offline               Fail instead of downloading missing models
  --report <file>         Write structured JSON report (for scanner integration)
  --version               Print version
  -h, --help              Show this help
`;

function parsePositiveInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(USAGE);
    process.exitCode = argv.length === 0 ? 1 : 0;
    return;
  }
  if (argv.includes('--version')) {
    process.stdout.write(`aurora ${packageJson.version}\n`);
    return;
  }

  const command = argv[0];
  const rest = command === 'self-check' || command === 'download-models' ? argv.slice(1) : argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      preprocess: { type: 'string', default: 'auto' },
      'skull-strip': { type: 'string', default: 'synthstrip' },
      threshold: { type: 'string' },
      threads: { type: 'string' },
      'cache-dir': { type: 'string' },
      offline: { type: 'boolean', default: false },
      report: { type: 'string' },
    },
  });

  const cacheDir = values['cache-dir'] || defaultCacheDir();
  const threads = values.threads !== undefined ? parsePositiveInt(values.threads, '--threads') : undefined;

  if (command === 'self-check') {
    const report = await checkInstallation({ cacheDir, threads });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === 'download-models') {
    const res = await downloadModels({ cacheDir, onProgress: (m) => process.stderr.write(`${m}\n`) });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (positionals.length !== 2) {
    throw new Error('Usage: aurora <t1c.nii.gz> <output_dir> [options]');
  }
  const threshold = values.threshold !== undefined ? Number(values.threshold) : 0.5;
  if (!Number.isFinite(threshold) || threshold < 0.05 || threshold > 0.95) {
    throw new Error('--threshold must be between 0.05 and 0.95');
  }

  const res = await runAurora({
    t1c: positionals[0],
    outputDir: positionals[1],
    threshold,
    preprocess: values.preprocess,
    skullStrip: values['skull-strip'],
    threads,
    cacheDir,
    offline: values.offline || process.env.NEURODESK_OFFLINE === '1',
    reportPath: values.report ?? null,
    onProgress: (m) => process.stderr.write(`${m}\n`),
  });
  process.stdout.write(`${res.outputDir}\n`);
  for (const notice of res.summary.notices ?? []) {
    process.stdout.write(`Notice: ${notice}\n`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? ` (${error.code})` : '';
  process.stderr.write(`aurora: ${message}${code}\n`);
  process.exitCode = 1;
});
