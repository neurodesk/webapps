#!/usr/bin/env node
import { parseArgs } from 'node:util';
import packageJson from '../package.json' with { type: 'json' };
import { checkInstallation, defaultCacheDir, downloadModels, runOpenAds } from '../src/node.js';

const USAGE = `OpenADS ${packageJson.version} — Acute stroke DWI segmentation, ASPECTS/JHU-ICBM reporting & StrokeView

Usage:
  openads <dwi.nii.gz> <output_dir> [--b0 FILE --b-value NUM] [--adc FILE] [--bval FILE] [options]
  openads <output_dir> --mask <mni_lesion.nii.gz> [--adc MNI_ADC] [--brainmask MNI_MASK] [options]
  openads download-models [--cache-dir DIR]
  openads self-check [--cache-dir DIR]

Options:
  --b0 <file>         Native low-b/b0 volume (used to compute ADC if --adc is omitted)
  --adc <file>        Native or MNI152 ADC volume (no b-value required for 3D DWI; 4D DWI without per-volume b-values still requires --b-value)
  --bval <file>       FSL .bval sidecar for 3D or 4D DWI (auto-discovered next to DWI if present)
  --dwi-json <file>   BIDS JSON sidecar for DWI (auto-discovered next to DWI if present)
  --b0-json <file>    BIDS JSON sidecar for low-b/b0 volume (auto-discovered next to b0 if present)
  --b-value <num>     High-b DWI b-value in s/mm^2 when computing ADC without a sidecar
  --b0-value <num>    Low-b image b-value in s/mm^2 when non-zero (assumed 0 for separate --b0 if omitted)
  --mask <file>       Pre-registered MNI152 (182x218x182) stroke lesion mask
  --brainmask <file>  Pre-registered MNI152 brain mask (paired with --mask)
  --syn               Run nonlinear ANTs SyN warp after affine MNI152 registration
  --no-shap           Skip TreeSHAP feature attributions
  --threshold <num>   DAGMNet DWI probability threshold (0..1, default: 0.5)
  --cohort-k <n>      Nearest StrokeFAIR cohort neighbors (10..250, default: 50)
  --threads <n>       CPU threads for ONNX Runtime
  --cache-dir <dir>   Verified asset cache directory
  --offline           Fail instead of downloading missing assets
  --report <file>     Write structured JSON report (for scanner integration)
  --version           Print version
  -h, --help          Show this help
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
    process.stdout.write(`openads ${packageJson.version}\n`);
    return;
  }

  const command = argv[0];
  const rest = command === 'self-check' || command === 'download-models' ? argv.slice(1) : argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      b0: { type: 'string' },
      adc: { type: 'string' },
      bval: { type: 'string' },
      'dwi-json': { type: 'string' },
      'b0-json': { type: 'string' },
      'b-value': { type: 'string' },
      'b0-value': { type: 'string' },
      mask: { type: 'string' },
      brainmask: { type: 'string' },
      syn: { type: 'boolean', default: false },
      'no-shap': { type: 'boolean', default: false },
      threshold: { type: 'string' },
      'cohort-k': { type: 'string' },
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
    return;
  }

  if (command === 'download-models') {
    const res = await downloadModels({ cacheDir, onProgress: (m) => process.stderr.write(`${m}\n`) });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  let dwi = null;
  let outputDir;
  if (positionals.length === 2) {
    dwi = positionals[0];
    outputDir = positionals[1];
  } else if (positionals.length === 1 && values.mask) {
    outputDir = positionals[0];
  } else {
    throw new Error('Usage: openads <dwi.nii.gz> <output_dir> [--b0 FILE] [--adc FILE] [options]');
  }

  const threshold = values.threshold !== undefined ? Number(values.threshold) : 0.5;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error('--threshold must be between 0 and 1');
  }
  const cohortK = values['cohort-k'] !== undefined ? parsePositiveInt(values['cohort-k'], '--cohort-k') : 50;
  let bValue = null;
  if (values['b-value'] !== undefined) {
    bValue = Number(values['b-value']);
    if (!Number.isFinite(bValue) || bValue <= 0) {
      throw new Error('--b-value must be a positive number in s/mm^2');
    }
  }
  let b0Value = null;
  if (values['b0-value'] !== undefined) {
    b0Value = Number(values['b0-value']);
    if (!Number.isFinite(b0Value) || b0Value < 0) {
      throw new Error('--b0-value must be a non-negative number in s/mm^2');
    }
  }

  const res = await runOpenAds({
    dwi,
    b0: values.b0 ?? null,
    adc: values.adc ?? null,
    bval: values.bval ?? null,
    dwiJson: values['dwi-json'] ?? null,
    b0Json: values['b0-json'] ?? null,
    bValue,
    b0Value,
    mask: values.mask ?? null,
    brainmask: values.brainmask ?? null,
    outputDir,
    runSyn: values.syn,
    runShap: !values['no-shap'],
    threshold,
    cohortK,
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
  process.stderr.write(`openads: ${message}${code}\n`);
  process.exitCode = 1;
});
