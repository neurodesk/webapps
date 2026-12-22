#!/usr/bin/env node
import { parseArgs } from 'node:util';

const HELP = `Usage: dwicorrect DWI.nii[.gz] OUTPUT_DIR [options]
       dwicorrect self-check

Eddy-like correction of a 4D diffusion MRI series (motion, eddy currents, susceptibility distortion, slice outliers).

Options:
  --bval FILE                     FSL b-values (auto-discovered beside DWI if omitted)
  --bvec FILE                     FSL b-vectors (auto-discovered beside DWI if omitted)
  --sidecar FILE                  BIDS JSON sidecar (auto-discovered beside DWI if omitted)
  --reverse FILE                  Optional reverse-PE b0 NIfTI on the DWI grid
  --reverse-sidecar FILE          Optional JSON sidecar for the reverse-PE image
  --fieldmap FILE                 Optional topup _fieldcoef or fieldmap (Hz) NIfTI
  --mask FILE                     Optional binary brain mask (default: MindGrab CPU on mean b0)
  --phase-encoding-direction DIR  Override BIDS PhaseEncodingDirection (i, i-, j, j-)
  --total-readout-time SEC        Override TotalReadoutTime in seconds
  --multiband N                   Override multiband acceleration factor
  --model NAME                    Signal prediction model: gp or shore
  --eddy-currents NAME            Eddy-current field: movement, linear, quadratic (default), cubic
  --iterations N                  Number of iterations (1..20, default: 5)
  --no-replace-outliers           Disable outlier slice replacement
  --outliers NAME                 Outlier grouping: sw, gw, or both
  --slice-to-volume               Enable slice-to-volume correction (requires SliceTiming)
  --threads N                     Native shoreline worker threads (1..64)
  --report FILE                   Write structured JSON artifact report
  -h, --help                      Show this help`;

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
      bval: { type: 'string' },
      bvec: { type: 'string' },
      sidecar: { type: 'string' },
      reverse: { type: 'string' },
      'reverse-sidecar': { type: 'string' },
      fieldmap: { type: 'string' },
      mask: { type: 'string' },
      'phase-encoding-direction': { type: 'string' },
      'total-readout-time': { type: 'string' },
      multiband: { type: 'string' },
      model: { type: 'string' },
      'eddy-currents': { type: 'string' },
      iterations: { type: 'string' },
      'no-replace-outliers': { type: 'boolean' },
      outliers: { type: 'string' },
      'slice-to-volume': { type: 'boolean' },
      threads: { type: 'string' },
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
    report = await nodeMod.checkInstallation();
  } else {
    if (positionals.length !== 2) {
      throw new Error('Provide DWI.nii[.gz] OUTPUT_DIR (or "self-check").');
    }
    const [input, output] = positionals;
    const totalReadoutTime = values['total-readout-time'] !== undefined ? Number(values['total-readout-time']) : null;
    if (totalReadoutTime !== null && (!Number.isFinite(totalReadoutTime) || totalReadoutTime <= 0)) {
      throw new Error('--total-readout-time must be a positive number of seconds.');
    }
    const multiband = values.multiband !== undefined ? parseIntOpt(values.multiband, 'multiband', 1, 64) : null;
    const iterations = values.iterations !== undefined ? parseIntOpt(values.iterations, 'iterations', 1, 20) : null;
    const threads = values.threads !== undefined ? parseIntOpt(values.threads, 'threads', 1, 64) : undefined;
    report = await nodeMod.correctDwi({
      input,
      output,
      bval: values.bval ?? null,
      bvec: values.bvec ?? null,
      sidecar: values.sidecar ?? null,
      reverse: values.reverse ?? null,
      reverseSidecar: values['reverse-sidecar'] ?? null,
      fieldmap: values.fieldmap ?? null,
      mask: values.mask ?? null,
      phaseEncodingDirection: values['phase-encoding-direction'] ?? null,
      totalReadoutTime,
      multiband,
      model: values.model ?? null,
      eddyCurrents: values['eddy-currents'] ?? null,
      iterations,
      replaceOutliers: !values['no-replace-outliers'],
      outliers: values.outliers ?? null,
      sliceToVolume: Boolean(values['slice-to-volume']),
      ...(threads !== undefined ? { threads } : {}),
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
