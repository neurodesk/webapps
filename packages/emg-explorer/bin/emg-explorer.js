#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  analyzeEmg,
  buildBurstsCsv,
  buildChannelsCsv,
  buildEnvelopesCsv,
  buildFatigueCsv,
  buildSummaryJson,
  DEFAULT_OPTIONS,
} from '../src/index.js';

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

function printUsage() {
  process.stdout.write(`Usage:
  emg-explorer <input.csv|tsv|txt|csv.gz> -o <out-dir> [options]
  emg-explorer self-check

Options:
  -o, --out-dir <dir>            Output directory (required)
  --input-unit <auto|uV|mV|V|au> Input amplitude unit (default: auto from headers, else uV)
  --sample-rate <auto|Hz>        Sampling rate in Hz or "auto" (default: auto)
  --filter-order <2|4>           Single-pass Butterworth order (default: 4; 2x effective zero-phase)
  --low-cut <Hz>                 High-pass cutoff frequency in Hz (default: 20)
  --high-cut <Hz>                Low-pass cutoff frequency in Hz (default: 450)
  --notch <Hz>                   Mains notch frequency in Hz, 0 to disable (default: 0)
  --notch-q <Q>                  Notch quality factor in [5, 100] (default: 30)
  --envelope-mode <mode>         rms | rectified_lp | hilbert (default: rms)
  --rms-window-ms <ms>           Moving RMS window in ms (default: 100)
  --envelope-cutoff <Hz>         Rectified low-pass cutoff in Hz (default: 6)
  --normalization-mode <mode>    physical | peak | mvc (default: physical)
  --mvc-amplitude <val>          MVC amplitude in output units (required for mvc mode)
  --tkeo-smooth-hz <Hz>          TKEO low-pass smoothing cutoff in Hz (default: 50)
  --tkeo-k <k>                   TKEO threshold multiplier in [1, 50] (default: 10)
  --merge-gap-ms <ms>            Merge bursts separated by <= gap ms (default: 150)
  --min-burst-ms <ms>            Minimum burst duration in ms (default: 200)
  --baseline-mode <auto|window>  Baseline noise estimation mode (default: auto)
  --baseline-start <sec>         Manual baseline start in seconds
  --baseline-end <sec>           Manual baseline end in seconds
  --fatigue-window <sec>         Fatigue epoch window duration in seconds (default: 2.0)
  --fatigue-step <sec>           Fatigue epoch step in seconds (default: 2.0)
  --max-envelope-rows <n>        Max rows in envelopes.csv (default: 4000)
  --report <path>                Write structured JSON report to path
  -h, --help                     Show this help message
  --version                      Show version
`);
}

function canonicalPathForComparison(filePath) {
  let current = resolve(filePath);
  const visited = new Set();
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      return realpathSync(current);
    } catch {
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          if (visited.has(current)) break;
          visited.add(current);
          const linkTarget = readlinkSync(current);
          current = resolve(dirname(current), linkTarget);
          continue;
        }
      } catch {
        // Non-existent leaf; resolve parent directory canonically.
      }
      const parent = dirname(current);
      const leaf = basename(current);
      if (parent === current) return current;
      try {
        return join(realpathSync(parent), leaf);
      } catch {
        return current;
      }
    }
  }
  return current;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function fileIdentitySync(filePath) {
  const canon = canonicalPathForComparison(filePath);
  let inodeKey = null;
  let isDirectory = false;
  try {
    const st = statSync(canon);
    isDirectory = st.isDirectory();
    if (st.dev !== undefined && st.ino !== undefined) {
      inodeKey = `${st.dev}:${st.ino}`;
    }
  } catch {
    // Target does not exist yet
  }
  return { raw: filePath, canon, canonLower: canon.toLowerCase(), inodeKey, isDirectory };
}

function sameTargetSync(a, b) {
  if (a.canon === b.canon) return true;
  if (a.canonLower === b.canonLower) return true;
  if (a.inodeKey && b.inodeKey && a.inodeKey === b.inodeKey) return true;
  return false;
}

function assertSafeReportPath(reportPath, inputPaths, plannedOutputPaths) {
  const protectedIds = [];
  for (const inputPath of inputPaths.filter(Boolean)) {
    protectedIds.push(fileIdentitySync(inputPath));
  }

  const outputIds = [];
  for (const outPath of plannedOutputPaths.filter(Boolean)) {
    const outId = fileIdentitySync(outPath);
    for (const prot of protectedIds) {
      if (sameTargetSync(outId, prot)) {
        throw new Error(`Generated output artifact ${outPath} would overwrite input file ${prot.raw}`);
      }
    }
    outputIds.push(outId);
  }

  if (!reportPath) return;
  const reportId = fileIdentitySync(reportPath);
  if (reportId.isDirectory) {
    throw new Error(`--report path cannot point to an existing directory: ${reportPath}`);
  }
  for (const prot of protectedIds) {
    if (sameTargetSync(reportId, prot)) {
      throw new Error(`--report path cannot overwrite input file: ${reportPath}`);
    }
  }
  for (const outId of outputIds) {
    if (sameTargetSync(reportId, outId)) {
      throw new Error(`--report path cannot collide with output artifact: ${reportPath}`);
    }
  }
}

function parseNumberStrict(value, name) {
  const s = String(value ?? '').trim();
  if (!s || !STRICT_DECIMAL_RE.test(s)) {
    throw new Error(`${name} must be a finite decimal number (got "${value}")`);
  }
  const n = Number(s);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a finite number (got "${value}")`);
  }
  return n;
}

function parseCliArgs(argv) {
  const positional = [];
  const opts = {
    outDir: null,
    report: null,
    inputUnit: 'auto',
    sampleRateHz: DEFAULT_OPTIONS.sampleRateHz,
    filterOrder: DEFAULT_OPTIONS.filterOrder,
    lowCutHz: DEFAULT_OPTIONS.lowCutHz,
    highCutHz: DEFAULT_OPTIONS.highCutHz,
    notchHz: DEFAULT_OPTIONS.notchHz,
    notchQ: DEFAULT_OPTIONS.notchQ,
    envelopeMode: DEFAULT_OPTIONS.envelopeMode,
    rmsWindowMs: DEFAULT_OPTIONS.rmsWindowMs,
    envelopeCutoffHz: DEFAULT_OPTIONS.envelopeCutoffHz,
    normalizationMode: DEFAULT_OPTIONS.normalizationMode,
    mvcAmplitude: DEFAULT_OPTIONS.mvcAmplitude,
    tkeoSmoothHz: DEFAULT_OPTIONS.tkeoSmoothHz,
    tkeoK: DEFAULT_OPTIONS.tkeoK,
    mergeGapMs: DEFAULT_OPTIONS.mergeGapMs,
    minBurstMs: DEFAULT_OPTIONS.minBurstMs,
    baselineMode: DEFAULT_OPTIONS.baselineMode,
    baselineStartSec: DEFAULT_OPTIONS.baselineStartSec,
    baselineEndSec: DEFAULT_OPTIONS.baselineEndSec,
    fatigueWindowSec: DEFAULT_OPTIONS.fatigueWindowSec,
    fatigueStepSec: DEFAULT_OPTIONS.fatigueStepSec,
    maxEnvelopeRows: 4000,
    help: false,
    version: false,
  };

  function nextValue(i, flag) {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    const v = argv[i + 1];
    if (v.startsWith('-') && !/^-(\d|\.)/.test(v)) {
      throw new Error(`Missing value for ${flag}`);
    }
    return v;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--version') {
      opts.version = true;
      continue;
    }
    if (arg === '-o' || arg === '--out-dir') {
      opts.outDir = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--report') {
      opts.report = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--input-unit') {
      opts.inputUnit = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--sample-rate') {
      const raw = nextValue(i, arg).trim();
      opts.sampleRateHz = raw.toLowerCase() === 'auto' ? 'auto' : parseNumberStrict(raw, '--sample-rate');
      i += 1;
      continue;
    }
    if (arg === '--filter-order') {
      opts.filterOrder = parseNumberStrict(nextValue(i, arg), '--filter-order');
      i += 1;
      continue;
    }
    if (arg === '--low-cut') {
      opts.lowCutHz = parseNumberStrict(nextValue(i, arg), '--low-cut');
      i += 1;
      continue;
    }
    if (arg === '--high-cut') {
      opts.highCutHz = parseNumberStrict(nextValue(i, arg), '--high-cut');
      i += 1;
      continue;
    }
    if (arg === '--notch') {
      opts.notchHz = parseNumberStrict(nextValue(i, arg), '--notch');
      i += 1;
      continue;
    }
    if (arg === '--notch-q') {
      opts.notchQ = parseNumberStrict(nextValue(i, arg), '--notch-q');
      i += 1;
      continue;
    }
    if (arg === '--envelope-mode') {
      opts.envelopeMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--rms-window-ms') {
      opts.rmsWindowMs = parseNumberStrict(nextValue(i, arg), '--rms-window-ms');
      i += 1;
      continue;
    }
    if (arg === '--envelope-cutoff') {
      opts.envelopeCutoffHz = parseNumberStrict(nextValue(i, arg), '--envelope-cutoff');
      i += 1;
      continue;
    }
    if (arg === '--normalization-mode') {
      opts.normalizationMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--mvc-amplitude') {
      opts.mvcAmplitude = parseNumberStrict(nextValue(i, arg), '--mvc-amplitude');
      i += 1;
      continue;
    }
    if (arg === '--tkeo-smooth-hz') {
      opts.tkeoSmoothHz = parseNumberStrict(nextValue(i, arg), '--tkeo-smooth-hz');
      i += 1;
      continue;
    }
    if (arg === '--tkeo-k') {
      opts.tkeoK = parseNumberStrict(nextValue(i, arg), '--tkeo-k');
      i += 1;
      continue;
    }
    if (arg === '--merge-gap-ms') {
      opts.mergeGapMs = parseNumberStrict(nextValue(i, arg), '--merge-gap-ms');
      i += 1;
      continue;
    }
    if (arg === '--min-burst-ms') {
      opts.minBurstMs = parseNumberStrict(nextValue(i, arg), '--min-burst-ms');
      i += 1;
      continue;
    }
    if (arg === '--baseline-mode') {
      opts.baselineMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--baseline-start') {
      opts.baselineStartSec = parseNumberStrict(nextValue(i, arg), '--baseline-start');
      i += 1;
      continue;
    }
    if (arg === '--baseline-end') {
      opts.baselineEndSec = parseNumberStrict(nextValue(i, arg), '--baseline-end');
      i += 1;
      continue;
    }
    if (arg === '--fatigue-window') {
      opts.fatigueWindowSec = parseNumberStrict(nextValue(i, arg), '--fatigue-window');
      i += 1;
      continue;
    }
    if (arg === '--fatigue-step') {
      opts.fatigueStepSec = parseNumberStrict(nextValue(i, arg), '--fatigue-step');
      i += 1;
      continue;
    }
    if (arg === '--max-envelope-rows') {
      opts.maxEnvelopeRows = parseNumberStrict(nextValue(i, arg), '--max-envelope-rows');
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  return { positional, opts };
}

function validateCliOptions(opts) {
  if (!['auto', 'uV', 'mV', 'V', 'au'].includes(opts.inputUnit)) {
    throw new Error(`Unsupported --input-unit "${opts.inputUnit}" (expected auto, uV, mV, V, or au)`);
  }
  if (opts.sampleRateHz !== 'auto' && (!Number.isFinite(opts.sampleRateHz) || opts.sampleRateHz <= 0)) {
    throw new Error(`--sample-rate must be "auto" or a positive number (got ${opts.sampleRateHz})`);
  }
  if (![2, 4].includes(opts.filterOrder)) {
    throw new Error(`--filter-order must be 2 or 4 (got ${opts.filterOrder})`);
  }
  if (!(opts.lowCutHz > 0) || !(opts.highCutHz > 0) || !(opts.lowCutHz < opts.highCutHz)) {
    throw new Error(`--low-cut (${opts.lowCutHz}) and --high-cut (${opts.highCutHz}) must be positive with lowCut < highCut`);
  }
  if (opts.notchHz < 0) {
    throw new Error(`--notch must be >= 0 (got ${opts.notchHz})`);
  }
  if (opts.notchQ < 5 || opts.notchQ > 100) {
    throw new Error(`--notch-q must lie in [5, 100] (got ${opts.notchQ})`);
  }
  if (!['rms', 'rectified_lp', 'hilbert'].includes(opts.envelopeMode)) {
    throw new Error(`Unsupported --envelope-mode "${opts.envelopeMode}"`);
  }
  if (!(opts.rmsWindowMs > 0)) {
    throw new Error(`--rms-window-ms must be positive (got ${opts.rmsWindowMs})`);
  }
  if (!(opts.envelopeCutoffHz > 0)) {
    throw new Error(`--envelope-cutoff must be positive (got ${opts.envelopeCutoffHz})`);
  }
  if (!['physical', 'peak', 'mvc'].includes(opts.normalizationMode)) {
    throw new Error(`Unsupported --normalization-mode "${opts.normalizationMode}"`);
  }
  if (opts.mvcAmplitude !== null && !(opts.mvcAmplitude > 0)) {
    throw new Error(`--mvc-amplitude must be positive (got ${opts.mvcAmplitude})`);
  }
  if (opts.normalizationMode === 'mvc' && opts.mvcAmplitude === null) {
    throw new Error('--mvc-amplitude is required when --normalization-mode is mvc');
  }
  if (!(opts.tkeoSmoothHz > 0)) {
    throw new Error(`--tkeo-smooth-hz must be positive (got ${opts.tkeoSmoothHz})`);
  }
  if (opts.tkeoK < 1 || opts.tkeoK > 50) {
    throw new Error(`--tkeo-k must lie in [1, 50] (got ${opts.tkeoK})`);
  }
  if (opts.mergeGapMs < 0) {
    throw new Error(`--merge-gap-ms must be >= 0 (got ${opts.mergeGapMs})`);
  }
  if (!(opts.minBurstMs > 0)) {
    throw new Error(`--min-burst-ms must be positive (got ${opts.minBurstMs})`);
  }
  if (!['auto', 'window'].includes(opts.baselineMode)) {
    throw new Error(`Unsupported --baseline-mode "${opts.baselineMode}"`);
  }
  if (opts.baselineStartSec !== null && opts.baselineStartSec < 0) {
    throw new Error(`--baseline-start must be >= 0 (got ${opts.baselineStartSec})`);
  }
  if (opts.baselineEndSec !== null && opts.baselineEndSec < 0) {
    throw new Error(`--baseline-end must be >= 0 (got ${opts.baselineEndSec})`);
  }
  if (opts.baselineStartSec !== null && opts.baselineEndSec !== null && !(opts.baselineEndSec > opts.baselineStartSec)) {
    throw new Error(`--baseline-end (${opts.baselineEndSec}) must exceed --baseline-start (${opts.baselineStartSec})`);
  }
  if (opts.baselineMode === 'window' && (opts.baselineStartSec === null || opts.baselineEndSec === null)) {
    throw new Error('--baseline-start and --baseline-end are required when --baseline-mode is window');
  }
  if (!(opts.fatigueWindowSec > 0)) {
    throw new Error(`--fatigue-window must be positive (got ${opts.fatigueWindowSec})`);
  }
  if (!(opts.fatigueStepSec > 0)) {
    throw new Error(`--fatigue-step must be positive (got ${opts.fatigueStepSec})`);
  }
  if (!Number.isInteger(opts.maxEnvelopeRows) || opts.maxEnvelopeRows < 1) {
    throw new Error(`--max-envelope-rows must be a positive integer (got ${opts.maxEnvelopeRows})`);
  }
  if (opts.report !== null && opts.report.trim() === '') {
    throw new Error('--report path cannot be empty');
  }
}

async function runSelfCheck() {
  const fs = 1000;
  const durationSec = 10;
  const n = fs * durationSec;
  const lines = ['time_s,biceps_uV'];
  for (let i = 0; i < n; i += 1) {
    const t = i / fs;
    // Deterministic low-amplitude baseline noise + clean 80 Hz burst from 3.0 to 7.0 s
    const noise = 2.0 * Math.sin(2 * Math.PI * 37 * t) + 1.5 * Math.cos(2 * Math.PI * 193 * t);
    const active = t >= 3.0 && t < 7.0 ? 200.0 * Math.sin(2 * Math.PI * 80 * t) : 0;
    lines.push(`${t.toFixed(4)},${(noise + active).toFixed(4)}`);
  }
  const csvBytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  const result = await analyzeEmg(csvBytes, { filename: 'self-check.csv' });
  const ch = result.channels[0];
  if (!ch || ch.status !== 'ok') {
    throw new Error(`Self-check channel status invalid: ${ch?.status}`);
  }
  if (ch.summary.burstCount !== 1) {
    throw new Error(`Self-check expected 1 burst, got ${ch.summary.burstCount}`);
  }
  if (Math.abs(ch.summary.wholeMdfHz - 80) > 2.0) {
    throw new Error(`Self-check expected MDF ~80 Hz, got ${ch.summary.wholeMdfHz}`);
  }
  const report = {
    ok: true,
    tool: 'emg-explorer',
    version: PACKAGE_JSON.version,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckSampleRateHz: result.metadata.sampleRateHz,
    selfCheckBurstCount: ch.summary.burstCount,
    selfCheckMdfHz: Number(ch.summary.wholeMdfHz.toFixed(4)),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === 'self-check') {
    if (rawArgv.length !== 1) {
      throw new Error(`Unexpected arguments after self-check: ${rawArgv.slice(1).join(' ')}`);
    }
    await runSelfCheck();
    return;
  }
  const { positional, opts } = parseCliArgs(rawArgv);
  if (opts.help) {
    printUsage();
    return;
  }
  if (opts.version) {
    process.stdout.write(`${PACKAGE_JSON.version}\n`);
    return;
  }
  if (positional[0] === 'self-check') {
    throw new Error('self-check accepts no options or extra arguments');
  }
  if (positional.length !== 1) {
    throw new Error('Expected exactly one input sEMG file path (.csv, .tsv, .txt, .csv.gz)');
  }
  if (!opts.outDir || opts.outDir.trim() === '') {
    throw new Error('Missing required output directory (-o / --out-dir)');
  }
  validateCliOptions(opts);

  const inputPath = resolve(positional[0]);
  const outDir = resolve(opts.outDir);

  const channelsCsvPath = join(outDir, 'channels.csv');
  const burstsCsvPath = join(outDir, 'bursts.csv');
  const fatigueCsvPath = join(outDir, 'fatigue.csv');
  const envelopesCsvPath = join(outDir, 'envelopes.csv');
  const summaryJsonPath = join(outDir, 'summary.json');
  const provenancePath = join(outDir, 'provenance.json');
  const plannedOutputs = [
    channelsCsvPath,
    burstsCsvPath,
    fatigueCsvPath,
    envelopesCsvPath,
    summaryJsonPath,
    provenancePath,
  ];
  assertSafeReportPath(opts.report, [inputPath], plannedOutputs);

  const rawBytes = new Uint8Array(readFileSync(inputPath));
  const result = await analyzeEmg(rawBytes, {
    filename: basename(inputPath),
    inputUnit: opts.inputUnit,
    sampleRateHz: opts.sampleRateHz,
    filterOrder: opts.filterOrder,
    lowCutHz: opts.lowCutHz,
    highCutHz: opts.highCutHz,
    notchHz: opts.notchHz,
    notchQ: opts.notchQ,
    envelopeMode: opts.envelopeMode,
    rmsWindowMs: opts.rmsWindowMs,
    envelopeCutoffHz: opts.envelopeCutoffHz,
    normalizationMode: opts.normalizationMode,
    mvcAmplitude: opts.mvcAmplitude,
    tkeoSmoothHz: opts.tkeoSmoothHz,
    tkeoK: opts.tkeoK,
    mergeGapMs: opts.mergeGapMs,
    minBurstMs: opts.minBurstMs,
    baselineMode: opts.baselineMode,
    baselineStartSec: opts.baselineStartSec,
    baselineEndSec: opts.baselineEndSec,
    fatigueWindowSec: opts.fatigueWindowSec,
    fatigueStepSec: opts.fatigueStepSec,
  });

  mkdirSync(outDir, { recursive: true });
  const summaryJson = buildSummaryJson(result);
  writeFileSync(channelsCsvPath, buildChannelsCsv(result), 'utf8');
  writeFileSync(burstsCsvPath, buildBurstsCsv(result), 'utf8');
  writeFileSync(fatigueCsvPath, buildFatigueCsv(result), 'utf8');
  writeFileSync(envelopesCsvPath, buildEnvelopesCsv(result, opts.maxEnvelopeRows), 'utf8');
  writeFileSync(summaryJsonPath, `${JSON.stringify(summaryJson, null, 2)}\n`, 'utf8');

  const provenance = {
    tool: 'emg-explorer',
    version: PACKAGE_JSON.version,
    timestamp: new Date().toISOString(),
    inputs: {
      signal: inputPath,
    },
    parameters: result.parameters,
    metadata: result.metadata,
  };
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');

  const report = {
    ok: true,
    tool: 'emg-explorer',
    version: PACKAGE_JSON.version,
    inputs: {
      signal: inputPath,
    },
    parameters: result.parameters,
    outputs: {
      channelsCsv: channelsCsvPath,
      burstsCsv: burstsCsvPath,
      fatigueCsv: fatigueCsvPath,
      envelopesCsv: envelopesCsvPath,
      summaryJson: summaryJsonPath,
      provenance: provenancePath,
    },
    summary: summaryJson,
  };

  if (opts.report) {
    const reportAbs = resolve(opts.report);
    mkdirSync(dirname(reportAbs), { recursive: true });
    writeFileSync(reportAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(
    `emg-explorer: analyzed ${result.metadata.nChannels} channel(s), ${result.metadata.nSamples} samples @ ${result.metadata.sampleRateHz} Hz -> ${outDir}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
