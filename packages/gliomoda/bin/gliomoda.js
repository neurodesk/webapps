#!/usr/bin/env node
import { parseArgs } from 'node:util';
import packageJson from '../package.json' with { type: 'json' };
import { checkInstallation, defaultCacheDir, downloadModels, runGlioModa } from '../src/node.js';

const USAGE = `GlioMODA ${packageJson.version} — Glioma segmentation on native or BraTS/SRI24 brain MRI

Usage:
  gliomoda <t1c.nii.gz> <output_dir> [--t2f FLAIR] [--t1n T1] [--t2w T2] [options]
  gliomoda <output_dir> --t2f FLAIR [--t1c T1c] [--t1n T1] [--t2w T2] [options]
  gliomoda download-models [--all] [--cache-dir DIR]
  gliomoda self-check [--cache-dir DIR]

Options:
  --t1c <file>            T1 contrast-enhanced volume (native or BraTS/SRI24)
  --t2f <file>            T2 FLAIR volume (native or BraTS/SRI24)
  --t1n <file>            T1 native volume (native or BraTS/SRI24)
  --t2w <file>            T2-weighted volume (native or BraTS/SRI24)
  --preprocess <mode>     Preprocessing mode: auto (default), always, never
  --skull-strip <method>  Brain extraction: synthstrip (default), bet, mindgrab, none
  --sequences <set>       Required sequence set: auto (default), t1c, t1c-t2f, t1c-t1n,
                          t1c-t2w, t1c-t1n-t2w, t1c-t2f-t1n-t2w
  --no-mirror             Disable 7-pass mirror TTA (faster CPU inference)
  --res-enc-l             Use the 4-sequence ResEncL model (requires all 4 modalities)
  --threads <n>           CPU threads for ONNX Runtime
  --cache-dir <dir>       Verified model cache directory
  --offline               Fail instead of downloading missing models
  --report <file>         Write structured JSON report (for scanner integration)
  --all                   Download all 12 models (including non-T1c and ResEncL)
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
    process.stdout.write(`gliomoda ${packageJson.version}\n`);
    return;
  }

  const command = argv[0];
  const rest = command === 'self-check' || command === 'download-models' ? argv.slice(1) : argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      t1c: { type: 'string' },
      t2f: { type: 'string' },
      t1n: { type: 'string' },
      t2w: { type: 'string' },
      preprocess: { type: 'string', default: 'auto' },
      'skull-strip': { type: 'string', default: 'synthstrip' },
      sequences: { type: 'string', default: 'auto' },
      'no-mirror': { type: 'boolean', default: false },
      'res-enc-l': { type: 'boolean', default: false },
      threads: { type: 'string' },
      'cache-dir': { type: 'string' },
      offline: { type: 'boolean', default: false },
      report: { type: 'string' },
      all: { type: 'boolean', default: false },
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
    const res = await downloadModels({ cacheDir, all: values.all, onProgress: (m) => process.stderr.write(`${m}\n`) });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  let outputDir;
  const inputs = { t1c: values.t1c, t2f: values.t2f, t1n: values.t1n, t2w: values.t2w };
  if (positionals.length === 2 && !inputs.t1c) {
    inputs.t1c = positionals[0];
    outputDir = positionals[1];
  } else if (positionals.length === 1) {
    outputDir = positionals[0];
  } else {
    throw new Error('Usage: gliomoda <t1c.nii.gz> <output_dir> [--t2f FLAIR] [--t1n T1] [--t2w T2] [options]');
  }

  const res = await runGlioModa({
    inputs,
    outputDir,
    mirror: !values['no-mirror'],
    resEncL: values['res-enc-l'],
    preprocess: values.preprocess,
    skullStrip: values['skull-strip'],
    sequences: values.sequences,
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
  process.stderr.write(`gliomoda: ${message}${code}\n`);
  process.exitCode = 1;
});
