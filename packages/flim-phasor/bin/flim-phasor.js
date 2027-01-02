#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  analyzeFlimPhasor,
  parseReferenceDecayCsv,
  parseSimfcsR64,
  parseSimfcsRef,
  sumReferenceDecay,
} from '../src/index.js';
import {
  assertSafeReportPath,
  parseStrictDecimal,
  readTiffStackNode,
  writeTiffStackNode,
} from '@neurodesk/microscopy-core/tiff-node';

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

function printUsage() {
  process.stdout.write(`Usage:
  flim-phasor <input.tif|tiff|ref|r64> -o <out-dir> [options]
  flim-phasor self-check

Options:
  -o, --out-dir <dir>              Output directory (required)
  --reference <path>               Optional IRF reference (TCSPC TIFF stack or 1D decay CSV/TSV)
  --reference-lifetime-ns <ns>     Known reference fluorophore lifetime in ns (default: 4.0)
  --frequency-mhz <MHz>            Laser repetition frequency in MHz (default: 80)
  --harmonic <1|2>                 Phasor harmonic order (default: 1)
  --bin-width-ns <ns>              Optional TCSPC temporal bin width in ns (for window QC check)
  --intensity-min <val>            Minimum intensity threshold (default: 100)
  --intensity-max <val>            Optional maximum intensity threshold
  --median-size <int>              Spatial median filter kernel size (odd >= 1, default: 3)
  --median-repeat <int>            Spatial median filter iterations (>= 0, default: 2)
  --enable-fret                    Enable FRET donor quenching trajectory and efficiency E map
  --donor-lifetime-ns <ns>         Donor-only lifetime in ns (optional; otherwise derived from donor-g/s)
  --donor-g <val>                  Donor-only phasor g coordinate (default: 0.72)
  --donor-s <val>                  Donor-only phasor s coordinate (default: 0.45)
  --donor-fretting <0..1>          Fretting donor fraction (default: 1.0)
  --donor-background <0..10>       Background photon ratio in [0, 10) (default: 0.1)
  --background-g <val>             Background phasor g coordinate (default: 0.6)
  --background-s <val>             Background phasor s coordinate (default: 0.41)
  --fret-max-dist <val>            Max phasor distance to FRET trajectory (default: 0.05)
  --cursor1-g <val>                Cursor 1 center g (default: 0.68)
  --cursor1-s <val>                Cursor 1 center s (default: 0.31)
  --cursor1-r <val>                Cursor 1 radius (default: 0.06)
  --cursor1-label <text>           Cursor 1 label (default: "Cursor 1")
  --cursor2-g <val>                Cursor 2 center g (default: 0.78)
  --cursor2-s <val>                Cursor 2 center s (default: 0.23)
  --cursor2-r <val>                Cursor 2 radius (default: 0.06)
  --cursor2-label <text>           Cursor 2 label (default: "Cursor 2")
  --report <path>                  Write structured JSON report to path
  -h, --help                       Show this help message
  --version                        Show version
`);
}

function parseNumberStrict(value, name) {
  return parseStrictDecimal(value, name);
}

function parseCliArgs(argv) {
  const positional = [];
  const opts = {
    outDir: null,
    report: null,
    reference: null,
    referenceLifetimeNs: 4.0,
    frequencyMhz: 80,
    harmonic: 1,
    binWidthNs: null,
    intensityMin: 100,
    intensityMax: null,
    medianSize: 3,
    medianRepeat: 2,
    enableFret: false,
    donorLifetimeNs: null,
    donorG: 0.72,
    donorS: 0.45,
    donorFretting: 1.0,
    donorBackground: 0.1,
    backgroundG: 0.6,
    backgroundS: 0.41,
    fretMaxDist: 0.05,
    cursor1G: 0.68,
    cursor1S: 0.31,
    cursor1R: 0.06,
    cursor1Label: 'Cursor 1',
    cursor2G: 0.78,
    cursor2S: 0.23,
    cursor2R: 0.06,
    cursor2Label: 'Cursor 2',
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
    if (arg === '--enable-fret') {
      opts.enableFret = true;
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
    if (arg === '--reference') {
      opts.reference = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--reference-lifetime-ns') {
      opts.referenceLifetimeNs = parseNumberStrict(nextValue(i, arg), '--reference-lifetime-ns');
      i += 1;
      continue;
    }
    if (arg === '--frequency-mhz') {
      opts.frequencyMhz = parseNumberStrict(nextValue(i, arg), '--frequency-mhz');
      i += 1;
      continue;
    }
    if (arg === '--harmonic') {
      opts.harmonic = parseNumberStrict(nextValue(i, arg), '--harmonic');
      i += 1;
      continue;
    }
    if (arg === '--bin-width-ns') {
      opts.binWidthNs = parseNumberStrict(nextValue(i, arg), '--bin-width-ns');
      i += 1;
      continue;
    }
    if (arg === '--intensity-min') {
      opts.intensityMin = parseNumberStrict(nextValue(i, arg), '--intensity-min');
      i += 1;
      continue;
    }
    if (arg === '--intensity-max') {
      opts.intensityMax = parseNumberStrict(nextValue(i, arg), '--intensity-max');
      i += 1;
      continue;
    }
    if (arg === '--median-size') {
      opts.medianSize = parseNumberStrict(nextValue(i, arg), '--median-size');
      i += 1;
      continue;
    }
    if (arg === '--median-repeat') {
      opts.medianRepeat = parseNumberStrict(nextValue(i, arg), '--median-repeat');
      i += 1;
      continue;
    }
    if (arg === '--donor-lifetime-ns') {
      opts.donorLifetimeNs = parseNumberStrict(nextValue(i, arg), '--donor-lifetime-ns');
      i += 1;
      continue;
    }
    if (arg === '--donor-g') {
      opts.donorG = parseNumberStrict(nextValue(i, arg), '--donor-g');
      i += 1;
      continue;
    }
    if (arg === '--donor-s') {
      opts.donorS = parseNumberStrict(nextValue(i, arg), '--donor-s');
      i += 1;
      continue;
    }
    if (arg === '--donor-fretting') {
      opts.donorFretting = parseNumberStrict(nextValue(i, arg), '--donor-fretting');
      i += 1;
      continue;
    }
    if (arg === '--donor-background') {
      opts.donorBackground = parseNumberStrict(nextValue(i, arg), '--donor-background');
      i += 1;
      continue;
    }
    if (arg === '--background-g') {
      opts.backgroundG = parseNumberStrict(nextValue(i, arg), '--background-g');
      i += 1;
      continue;
    }
    if (arg === '--background-s') {
      opts.backgroundS = parseNumberStrict(nextValue(i, arg), '--background-s');
      i += 1;
      continue;
    }
    if (arg === '--fret-max-dist') {
      opts.fretMaxDist = parseNumberStrict(nextValue(i, arg), '--fret-max-dist');
      i += 1;
      continue;
    }
    if (arg === '--cursor1-g') {
      opts.cursor1G = parseNumberStrict(nextValue(i, arg), '--cursor1-g');
      i += 1;
      continue;
    }
    if (arg === '--cursor1-s') {
      opts.cursor1S = parseNumberStrict(nextValue(i, arg), '--cursor1-s');
      i += 1;
      continue;
    }
    if (arg === '--cursor1-r') {
      opts.cursor1R = parseNumberStrict(nextValue(i, arg), '--cursor1-r');
      i += 1;
      continue;
    }
    if (arg === '--cursor1-label') {
      opts.cursor1Label = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--cursor2-g') {
      opts.cursor2G = parseNumberStrict(nextValue(i, arg), '--cursor2-g');
      i += 1;
      continue;
    }
    if (arg === '--cursor2-s') {
      opts.cursor2S = parseNumberStrict(nextValue(i, arg), '--cursor2-s');
      i += 1;
      continue;
    }
    if (arg === '--cursor2-r') {
      opts.cursor2R = parseNumberStrict(nextValue(i, arg), '--cursor2-r');
      i += 1;
      continue;
    }
    if (arg === '--cursor2-label') {
      opts.cursor2Label = nextValue(i, arg);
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
  if (!(opts.frequencyMhz > 0)) {
    throw new Error(`--frequency-mhz must be positive (got ${opts.frequencyMhz})`);
  }
  if (opts.harmonic !== 1 && opts.harmonic !== 2) {
    throw new Error(`--harmonic must be 1 or 2 (got ${opts.harmonic})`);
  }
  if (!(opts.referenceLifetimeNs >= 0)) {
    throw new Error(`--reference-lifetime-ns must be >= 0 (got ${opts.referenceLifetimeNs})`);
  }
  if (opts.binWidthNs !== null && !(opts.binWidthNs > 0)) {
    throw new Error(`--bin-width-ns must be positive (got ${opts.binWidthNs})`);
  }
  if (opts.intensityMin < 0) {
    throw new Error(`--intensity-min must be >= 0 (got ${opts.intensityMin})`);
  }
  if (opts.intensityMax !== null && opts.intensityMax < opts.intensityMin) {
    throw new Error(`--intensity-max (${opts.intensityMax}) must be >= --intensity-min (${opts.intensityMin})`);
  }
  if (!Number.isInteger(opts.medianSize) || opts.medianSize < 1 || opts.medianSize % 2 === 0) {
    throw new Error(`--median-size must be a positive odd integer (got ${opts.medianSize})`);
  }
  if (!Number.isInteger(opts.medianRepeat) || opts.medianRepeat < 0) {
    throw new Error(`--median-repeat must be an integer >= 0 (got ${opts.medianRepeat})`);
  }
  if (opts.donorLifetimeNs !== null && !(opts.donorLifetimeNs > 0)) {
    throw new Error(`--donor-lifetime-ns must be positive (got ${opts.donorLifetimeNs})`);
  }
  if (opts.donorFretting <= 0 || opts.donorFretting > 1) {
    throw new Error(`--donor-fretting must lie in (0, 1] (got ${opts.donorFretting})`);
  }
  if (opts.donorBackground < 0 || opts.donorBackground >= 10) {
    throw new Error(`--donor-background must lie in [0, 10) (got ${opts.donorBackground})`);
  }
  if (!(opts.fretMaxDist > 0)) {
    throw new Error(`--fret-max-dist must be positive (got ${opts.fretMaxDist})`);
  }
  if (!(opts.cursor1R > 0) || !(opts.cursor2R > 0)) {
    throw new Error('Cursor radii (--cursor1-r, --cursor2-r) must be positive');
  }
  if (opts.reference !== null && opts.reference.trim() === '') {
    throw new Error('--reference path cannot be empty');
  }
  if (opts.report !== null && opts.report.trim() === '') {
    throw new Error('--report path cannot be empty');
  }
}

function validateTcspcStack(stack, fileName) {
  if (stack.samplesPerPixel > 1) {
    throw new Error(`${fileName} has ${stack.samplesPerPixel} samples per pixel; FLIM requires a single-channel stack.`);
  }
  const meta = stack.metadata || {};
  if (meta.sizeC != null && meta.sizeC > 1) {
    throw new Error(`${fileName} is multi-channel (${meta.sizeC} channels); extract a single channel first.`);
  }
  if (meta.sizeZ != null && meta.sizeZ > 1 && meta.sizeT != null && meta.sizeT > 1) {
    throw new Error(`${fileName} has both Z (${meta.sizeZ}) and T (${meta.sizeT}) axes; supply a single 2D+decay stack.`);
  }
  if (!Number.isInteger(stack.pages) || stack.pages < 4) {
    throw new Error(`${fileName} has ${stack.pages} TIFF pages; a TCSPC decay stack requires at least 4 temporal bins.`);
  }
}

function decodeTextAutoEncoding(bytes, fileName) {
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const sampleLen = Math.min(bytes.byteLength, 512);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0) nulCount += 1;
  }
  if (nulCount > 4) {
    throw new Error(`${fileName} appears to be UTF-16 without a BOM or binary; save as UTF-8 CSV/TSV.`);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

async function decodePrimaryFlimNode(filePath) {
  const lower = filePath.toLowerCase();
  const bytes = new Uint8Array(readFileSync(filePath));
  if (lower.endsWith('.ref')) {
    return { kind: 'simfcs', format: 'simfcs-ref', ...parseSimfcsRef(bytes) };
  }
  if (lower.endsWith('.r64')) {
    return { kind: 'simfcs', format: 'simfcs-r64', ...(await parseSimfcsR64(bytes)) };
  }
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) {
    const stack = readTiffStackNode(bytes);
    validateTcspcStack(stack, filePath);
    return {
      kind: 'tcspc',
      format: 'tcspc-tiff',
      bins: stack.pages,
      height: stack.height,
      width: stack.width,
      data: stack.data,
      dtype: stack.dtype,
    };
  }
  throw new Error(
    `Unsupported FLIM file "${filePath}". Supported formats: TCSPC TIFF (.tif/.tiff) and SimFCS (.ref/.r64).`,
  );
}

function decodeReferenceFlimNode(filePath) {
  const lower = filePath.toLowerCase();
  const bytes = new Uint8Array(readFileSync(filePath));
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) {
    const stack = readTiffStackNode(bytes);
    validateTcspcStack(stack, filePath);
    return {
      format: 'tcspc-tiff',
      bins: stack.pages,
      decay: sumReferenceDecay(stack.data, stack.pages, stack.height, stack.width),
    };
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const text = decodeTextAutoEncoding(bytes, filePath);
    const decay = parseReferenceDecayCsv(text);
    return {
      format: 'decay-csv',
      bins: decay.length,
      decay,
    };
  }
  throw new Error(
    `Unsupported IRF reference file "${filePath}". Use a TCSPC TIFF stack (.tif/.tiff) or 1D decay curve (.csv/.tsv/.txt).`,
  );
}

function encodeFloat32Map(values, width, height, description) {
  const f32 = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    f32[i] = Number.isFinite(v) ? v : Number.NaN;
  }
  return writeTiffStackNode({ width, height, data: f32, description });
}

function encodePhasorStack(intensity, g, s, width, height, description) {
  const n = width * height;
  const stacked = new Float32Array(3 * n);
  for (let i = 0; i < n; i += 1) {
    stacked[i] = Number.isFinite(intensity[i]) ? intensity[i] : Number.NaN;
    stacked[n + i] = Number.isFinite(g[i]) ? g[i] : Number.NaN;
    stacked[2 * n + i] = Number.isFinite(s[i]) ? s[i] : Number.NaN;
  }
  return writeTiffStackNode({ width, height, data: stacked, description });
}

function runSelfCheck() {
  // Periodic-wrapped 64-bin TCSPC exponential decay with tau=2.5 ns + tau_ref=4.0 ns at 80 MHz
  const freqMhz = 80;
  const periodNs = 1000 / freqMhz; // 12.5 ns
  const bins = 64;
  const dt = periodNs / bins;
  const shiftBins = 7;
  const makeDecay = (tauNs) => {
    const d = new Float64Array(bins);
    for (let k = 0; k < bins; k += 1) {
      const idx = (k + shiftBins) % bins;
      d[idx] = 1000 * Math.exp(-(k * dt) / tauNs);
    }
    return d;
  };
  const sampleDecay = makeDecay(2.5);
  const refDecay = makeDecay(4.0);
  const W = 8;
  const H = 8;
  const data = new Float32Array(bins * W * H);
  for (let k = 0; k < bins; k += 1) {
    data.fill(sampleDecay[k], k * W * H, (k + 1) * W * H);
  }
  const analysis = analyzeFlimPhasor(
    { kind: 'tcspc', bins, width: W, height: H, data, referenceDecay: refDecay },
    { frequencyMhz: freqMhz, harmonic: 1, referenceLifetimeNs: 4.0, medianSize: 1, medianRepeat: 0 },
  );
  const tauPhi = analysis.summary.whole.tauPhiNs.median;
  const tauMod = analysis.summary.whole.tauModNs.median;
  // Exact discrete-bin calibrated recovery is within ~0.05 ns of continuous 2.5 ns
  if (Math.abs(tauPhi - 2.5) > 0.05 || Math.abs(tauMod - 2.5) > 0.05) {
    throw new Error(`Self-check lifetime mismatch: tauPhi=${tauPhi}, tauMod=${tauMod} (expected ~2.5 ns)`);
  }
  const report = {
    ok: true,
    tool: 'flim-phasor',
    version: PACKAGE_JSON.version,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckTauPhiNs: Number(tauPhi.toFixed(4)),
    selfCheckTauModNs: Number(tauMod.toFixed(4)),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === 'self-check') {
    if (rawArgv.length !== 1) {
      throw new Error(`Unexpected arguments after self-check: ${rawArgv.slice(1).join(' ')}`);
    }
    runSelfCheck();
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
    throw new Error('Expected exactly one input FLIM file path (.tif/.tiff TCSPC stack or .ref/.r64 SimFCS)');
  }
  if (!opts.outDir || opts.outDir.trim() === '') {
    throw new Error('Missing required output directory (-o / --out-dir)');
  }
  validateCliOptions(opts);

  const inputPath = resolve(positional[0]);
  const refPath = opts.reference ? resolve(opts.reference) : null;
  const outDir = resolve(opts.outDir);

  const metricsCsvPath = join(outDir, 'metrics.csv');
  const tauPhiPath = join(outDir, 'tau_phi.tif');
  const tauModPath = join(outDir, 'tau_mod.tif');
  const phasorGsPath = join(outDir, 'phasor_gs.tif');
  const cursorMaskPath = join(outDir, 'cursor_mask.tif');
  const fretPath = join(outDir, 'fret_efficiency.tif');
  const provenancePath = join(outDir, 'provenance.json');
  const plannedOutputs = [
    metricsCsvPath,
    tauPhiPath,
    tauModPath,
    phasorGsPath,
    cursorMaskPath,
    provenancePath,
  ];
  if (opts.enableFret) plannedOutputs.push(fretPath);

  assertSafeReportPath(opts.report, [inputPath, refPath], plannedOutputs);

  const primary = await decodePrimaryFlimNode(inputPath);
  let referenceDecay = null;
  const hasAttachedReference = Boolean(refPath);
  if (refPath && primary.kind === 'tcspc') {
    const ref = decodeReferenceFlimNode(refPath);
    referenceDecay = ref.decay;
  }

  const analysis = analyzeFlimPhasor(
    { ...primary, referenceDecay, hasAttachedReference },
    {
      frequencyMhz: opts.frequencyMhz,
      harmonic: opts.harmonic,
      binWidthNs: opts.binWidthNs,
      referenceLifetimeNs: opts.referenceLifetimeNs,
      intensityMin: opts.intensityMin,
      intensityMax: opts.intensityMax,
      medianSize: opts.medianSize,
      medianRepeat: opts.medianRepeat,
      enableFret: opts.enableFret,
      donorLifetimeNs: opts.donorLifetimeNs,
      donorG: opts.donorG,
      donorS: opts.donorS,
      donorFretting: opts.donorFretting,
      donorBackground: opts.donorBackground,
      backgroundG: opts.backgroundG,
      backgroundS: opts.backgroundS,
      fretMaxDist: opts.fretMaxDist,
      cursor1G: opts.cursor1G,
      cursor1S: opts.cursor1S,
      cursor1R: opts.cursor1R,
      cursor1Label: opts.cursor1Label,
      cursor2G: opts.cursor2G,
      cursor2S: opts.cursor2S,
      cursor2R: opts.cursor2R,
      cursor2Label: opts.cursor2Label,
    },
  );

  mkdirSync(outDir, { recursive: true });
  writeFileSync(metricsCsvPath, analysis.metricsCsv, 'utf8');
  writeFileSync(
    tauPhiPath,
    encodeFloat32Map(
      analysis.tauPhi,
      analysis.width,
      analysis.height,
      `FLIM phase lifetime tau_phi (ns, f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
    ),
  );
  writeFileSync(
    tauModPath,
    encodeFloat32Map(
      analysis.tauMod,
      analysis.width,
      analysis.height,
      `FLIM modulation lifetime tau_m (ns, f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
    ),
  );
  writeFileSync(
    phasorGsPath,
    encodePhasorStack(
      analysis.intensity,
      analysis.g,
      analysis.s,
      analysis.width,
      analysis.height,
      `FLIM phasor stack [intensity, g, s] (f=${analysis.summary.frequencyMhz} MHz, h=${analysis.summary.harmonic})`,
    ),
  );
  writeFileSync(
    cursorMaskPath,
    writeTiffStackNode({
      width: analysis.width,
      height: analysis.height,
      data: analysis.cursorMask,
      description: 'FLIM phasor-ROI cursor back-projection mask (0=none, 1=Cursor 1, 2=Cursor 2, 3=overlap)',
    }),
  );
  if (analysis.fretEfficiency) {
    writeFileSync(
      fretPath,
      encodeFloat32Map(
        analysis.fretEfficiency,
        analysis.width,
        analysis.height,
        `FLIM FRET efficiency E in [0, 1] (tau_D=${analysis.summary.fret.donorLifetimeNs.toFixed(4)} ns)`,
      ),
    );
  }

  const outputs = {
    metricsCsv: metricsCsvPath,
    tauPhiTif: tauPhiPath,
    tauModTif: tauModPath,
    phasorGsTif: phasorGsPath,
    cursorMaskTif: cursorMaskPath,
    ...(analysis.fretEfficiency ? { fretEfficiencyTif: fretPath } : {}),
    provenance: provenancePath,
  };
  const provenance = {
    tool: 'flim-phasor',
    version: PACKAGE_JSON.version,
    timestamp: new Date().toISOString(),
    inputs: {
      primary: inputPath,
      ...(refPath ? { reference: refPath } : {}),
    },
    parameters: {
      frequencyMhz: opts.frequencyMhz,
      harmonic: opts.harmonic,
      binWidthNs: opts.binWidthNs,
      referenceLifetimeNs: opts.referenceLifetimeNs,
      intensityMin: opts.intensityMin,
      intensityMax: opts.intensityMax,
      medianSize: opts.medianSize,
      medianRepeat: opts.medianRepeat,
      enableFret: opts.enableFret,
      donorLifetimeNs: opts.donorLifetimeNs,
      donorG: opts.donorG,
      donorS: opts.donorS,
      donorFretting: opts.donorFretting,
      donorBackground: opts.donorBackground,
      backgroundG: opts.backgroundG,
      backgroundS: opts.backgroundS,
      fretMaxDist: opts.fretMaxDist,
      cursor1G: opts.cursor1G,
      cursor1S: opts.cursor1S,
      cursor1R: opts.cursor1R,
      cursor1Label: opts.cursor1Label,
      cursor2G: opts.cursor2G,
      cursor2S: opts.cursor2S,
      cursor2R: opts.cursor2R,
      cursor2Label: opts.cursor2Label,
    },
    summary: analysis.summary,
  };
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');

  const report = {
    ok: true,
    tool: 'flim-phasor',
    version: PACKAGE_JSON.version,
    inputs: provenance.inputs,
    parameters: provenance.parameters,
    outputs,
    summary: analysis.summary,
  };
  if (opts.report) {
    const reportAbs = resolve(opts.report);
    mkdirSync(dirname(reportAbs), { recursive: true });
    writeFileSync(reportAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(
    `flim-phasor: ${analysis.summary.sourceKind} (${analysis.summary.qc.validPixels} valid px, tau_phi=${analysis.summary.whole.tauPhiNs.median?.toFixed(3)} ns) -> ${outDir}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
