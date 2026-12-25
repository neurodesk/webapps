#!/usr/bin/env node
import { checkInstallation, LIMBSTACK_VERSION, runLimbStack } from '../src/node.js';

const VALID_BODY_PARTS = new Set(['leg', 'thigh', 'arm']);
const VALID_BLEND_MODES = new Set(['linear', 'upper', 'lower']);
const VALID_BODY_MASK_MODES = new Set(['auto', 'generate', 'none']);
const VALID_LABEL_SCHEMES = new Set(['auto', 'generic', 'workshop-leg']);

function usage() {
  console.log(`LimbStack MRI v${LIMBSTACK_VERSION}

Usage:
  limbstack <slab1.nii.gz> <output-dir> [options]
  limbstack self-check

Options:
  --slab2 <path>               Second overlapping FSE/T1w anatomical slab
  --slab3 <path>               Third overlapping FSE/T1w anatomical slab
  --ute-e1 <path>              Short-TE UTE echo volume for dES tendon map
  --ute-e2 <path>              Long-TE UTE echo volume for dES tendon map
  --segmentation <path>        Optional integer muscle label map
  --body-part <leg|thigh|arm>  Anatomical region (default: leg)
  --blend-mode <linear|upper|lower>  Slab overlap blending mode (default: linear)
  --body-mask-mode <auto|generate|none>  Limb compartment mask mode (default: auto)
  --body-mask-threshold <num>  Otsu threshold scale (default: 0.25)
  --label-scheme <auto|generic|workshop-leg>  Uploaded label scheme (default: auto)
  --report <path>              Write JSON execution report
  --quiet                      Suppress progress logs
  --version                    Show version
  --help                       Show this help`);
}

function takeValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    const err = new Error(`Option ${flag} requires a value`);
    err.code = 'INVALID_ARGS';
    throw err;
  }
  return argv[index + 1];
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    usage();
    return;
  }
  if (argv.includes('--version') || argv.includes('-V')) {
    console.log(LIMBSTACK_VERSION);
    return;
  }
  if (argv[0] === 'self-check') {
    const info = await checkInstallation();
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  const positional = [];
  const opts = {
    slab2: null,
    slab3: null,
    uteE1: null,
    uteE2: null,
    segmentation: null,
    bodyPart: 'leg',
    blendMode: 'linear',
    bodyMaskMode: 'auto',
    bodyMaskThreshold: 0.25,
    labelScheme: 'auto',
    reportPath: null,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--slab2':
        opts.slab2 = takeValue(argv, i, arg);
        i++;
        break;
      case '--slab3':
        opts.slab3 = takeValue(argv, i, arg);
        i++;
        break;
      case '--ute-e1':
        opts.uteE1 = takeValue(argv, i, arg);
        i++;
        break;
      case '--ute-e2':
        opts.uteE2 = takeValue(argv, i, arg);
        i++;
        break;
      case '--segmentation':
        opts.segmentation = takeValue(argv, i, arg);
        i++;
        break;
      case '--body-part': {
        const val = takeValue(argv, i, arg);
        if (!VALID_BODY_PARTS.has(val)) {
          const err = new Error(`Invalid --body-part value: ${val} (expected leg, thigh, or arm)`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        opts.bodyPart = val;
        i++;
        break;
      }
      case '--blend-mode': {
        const val = takeValue(argv, i, arg);
        if (!VALID_BLEND_MODES.has(val)) {
          const err = new Error(`Invalid --blend-mode value: ${val} (expected linear, upper, or lower)`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        opts.blendMode = val;
        i++;
        break;
      }
      case '--body-mask-mode': {
        const val = takeValue(argv, i, arg);
        if (!VALID_BODY_MASK_MODES.has(val)) {
          const err = new Error(`Invalid --body-mask-mode value: ${val} (expected auto, generate, or none)`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        opts.bodyMaskMode = val;
        i++;
        break;
      }
      case '--body-mask-threshold': {
        const raw = takeValue(argv, i, arg);
        const val = Number(raw);
        if (!Number.isFinite(val) || val <= 0 || val > 1) {
          const err = new Error(`Invalid --body-mask-threshold value: ${raw}`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        opts.bodyMaskThreshold = val;
        i++;
        break;
      }
      case '--label-scheme': {
        const val = takeValue(argv, i, arg);
        if (!VALID_LABEL_SCHEMES.has(val)) {
          const err = new Error(`Invalid --label-scheme value: ${val} (expected auto, generic, or workshop-leg)`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        opts.labelScheme = val;
        i++;
        break;
      }
      case '--report':
        opts.reportPath = takeValue(argv, i, arg);
        i++;
        break;
      case '--quiet':
        opts.quiet = true;
        break;
      default:
        if (arg.startsWith('-')) {
          const err = new Error(`Unknown option: ${arg}`);
          err.code = 'INVALID_ARGS';
          throw err;
        }
        positional.push(arg);
        break;
    }
  }

  if (positional.length < 2) {
    const err = new Error('Expected <slab1.nii.gz> and <output-dir>.');
    err.code = 'INVALID_ARGS';
    throw err;
  }

  const [slab1, outputDir] = positional;
  await runLimbStack({
    slab1,
    slab2: opts.slab2,
    slab3: opts.slab3,
    uteE1: opts.uteE1,
    uteE2: opts.uteE2,
    segmentation: opts.segmentation,
    outputDir,
    bodyPart: opts.bodyPart,
    blendMode: opts.blendMode,
    bodyMaskMode: opts.bodyMaskMode,
    bodyMaskThreshold: opts.bodyMaskThreshold,
    labelScheme: opts.labelScheme,
    reportPath: opts.reportPath,
    onLog: (msg) => {
      if (!opts.quiet) console.error(`[limbstack] ${msg}`);
    },
  });
}

main().catch((err) => {
  const code = err?.code ? `[${err.code}] ` : '';
  console.error(`${code}${err?.message ?? String(err)}`);
  process.exit(1);
});
