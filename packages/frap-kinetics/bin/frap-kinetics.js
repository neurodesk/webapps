#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  analyzeFrapMovie,
  analyzeFrapTable,
  formatCurvesCsv,
  formatMetricsCsv,
} from '../src/index.js';
import {
  assertSafeReportPath,
  parseOmePlaneTimes,
  parseStrictDecimal,
  readTiffStackNode,
  writeTiffStackNode,
} from '@neurodesk/microscopy-core/tiff-node';

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

function printUsage() {
  process.stdout.write(`Usage:
  frap-kinetics <input.tif|tiff|csv|tsv> -o <out-dir> [options]
  frap-kinetics self-check

Options:
  -o, --out-dir <dir>                 Output directory (required)
  --model <mode>                      auto | single_exp | double_exp | soumpasis (default: auto)
  --normalization <mode>              double | fullscale | single (default: double)
  --bleach-frame <auto|idx>           0-based bleach frame index or "auto" (default: auto)
  --bleach-delay <sec>                Delay between bleach pulse and first post-bleach frame (default: 0)
  --bleach-radius-um <um>             Explicit circular bleach radius in um (enables Soumpasis D on CSV)
  --frame-interval <sec>              Override TIFF frame interval dt in seconds
  --pixel-size-um <um>                Override TIFF pixel size in um/px
  --roi-mask <mask.tif>               Single-page 2D integer ROI mask TIFF (1=bleach, 2=ref, 3=bg or bitmask)
  --roi-mode <auto|circle|mask>       Movie ROI mode (default: auto, or mask if --roi-mask provided)
  --bleach-x <px>                     Circle bleach center X in pixels (when --roi-mode circle)
  --bleach-y <px>                     Circle bleach center Y in pixels (when --roi-mode circle)
  --bleach-radius-px <px>             Circle bleach radius in pixels (when --roi-mode circle)
  --reference-mode <mode>             whole_cell | whole_fov | circle | none (default: whole_cell)
  --ref-x <px>                        Circle reference center X (when --reference-mode circle)
  --ref-y <px>                        Circle reference center Y (when --reference-mode circle)
  --ref-radius-px <px>                Circle reference radius px (when --reference-mode circle)
  --background-mode <mode>            auto | circle | constant | none (default: auto)
  --bg-x <px>                         Circle background center X (when --background-mode circle)
  --bg-y <px>                         Circle background center Y (when --background-mode circle)
  --bg-radius-px <px>                 Circle background radius px (when --background-mode circle)
  --background-constant <val>         Constant background offset (when --background-mode constant)
  --drift-correction <none|rigid>     Movie drift correction mode (default: none)
  --time-column <name>                Explicit CSV time column name
  --bleach-column <name>              Explicit CSV bleach column name
  --reference-column <name>           Explicit CSV reference column name
  --background-column <name>          Explicit CSV background column name
  --report <path>                     Write structured JSON report to path
  -h, --help                          Show this help message
  --version                           Show version
`);
}

function isTiffFileName(name) {
  return /\.(?:tif|tiff|ome\.tif|ome\.tiff)$/i.test(String(name ?? ''));
}

function parseNumberStrict(value, name) {
  return parseStrictDecimal(value, name);
}

function parseCliArgs(argv) {
  const positional = [];
  const opts = {
    outDir: null,
    report: null,
    model: 'auto',
    normalization: 'double',
    bleachFrame: 'auto',
    bleachDelaySec: 0,
    bleachRadiusUm: null,
    frameIntervalSec: null,
    pixelSizeUm: null,
    roiMask: null,
    roiMode: null,
    bleachX: null,
    bleachY: null,
    bleachRadiusPx: null,
    referenceMode: 'whole_cell',
    refX: null,
    refY: null,
    refRadiusPx: null,
    backgroundMode: 'auto',
    bgX: null,
    bgY: null,
    bgRadiusPx: null,
    backgroundConstant: 0,
    driftCorrection: 'none',
    timeColumn: null,
    bleachColumn: null,
    referenceColumn: null,
    backgroundColumn: null,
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
    if (arg === '--model') {
      opts.model = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--normalization') {
      opts.normalization = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--bleach-frame') {
      const raw = nextValue(i, arg).trim();
      opts.bleachFrame = raw.toLowerCase() === 'auto' ? 'auto' : parseNumberStrict(raw, '--bleach-frame');
      i += 1;
      continue;
    }
    if (arg === '--bleach-delay') {
      opts.bleachDelaySec = parseNumberStrict(nextValue(i, arg), '--bleach-delay');
      i += 1;
      continue;
    }
    if (arg === '--bleach-radius-um') {
      opts.bleachRadiusUm = parseNumberStrict(nextValue(i, arg), '--bleach-radius-um');
      i += 1;
      continue;
    }
    if (arg === '--frame-interval') {
      opts.frameIntervalSec = parseNumberStrict(nextValue(i, arg), '--frame-interval');
      i += 1;
      continue;
    }
    if (arg === '--pixel-size-um') {
      opts.pixelSizeUm = parseNumberStrict(nextValue(i, arg), '--pixel-size-um');
      i += 1;
      continue;
    }
    if (arg === '--roi-mask') {
      opts.roiMask = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--roi-mode') {
      opts.roiMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--bleach-x') {
      opts.bleachX = parseNumberStrict(nextValue(i, arg), '--bleach-x');
      i += 1;
      continue;
    }
    if (arg === '--bleach-y') {
      opts.bleachY = parseNumberStrict(nextValue(i, arg), '--bleach-y');
      i += 1;
      continue;
    }
    if (arg === '--bleach-radius-px') {
      opts.bleachRadiusPx = parseNumberStrict(nextValue(i, arg), '--bleach-radius-px');
      i += 1;
      continue;
    }
    if (arg === '--reference-mode') {
      opts.referenceMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--ref-x') {
      opts.refX = parseNumberStrict(nextValue(i, arg), '--ref-x');
      i += 1;
      continue;
    }
    if (arg === '--ref-y') {
      opts.refY = parseNumberStrict(nextValue(i, arg), '--ref-y');
      i += 1;
      continue;
    }
    if (arg === '--ref-radius-px') {
      opts.refRadiusPx = parseNumberStrict(nextValue(i, arg), '--ref-radius-px');
      i += 1;
      continue;
    }
    if (arg === '--background-mode') {
      opts.backgroundMode = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--bg-x') {
      opts.bgX = parseNumberStrict(nextValue(i, arg), '--bg-x');
      i += 1;
      continue;
    }
    if (arg === '--bg-y') {
      opts.bgY = parseNumberStrict(nextValue(i, arg), '--bg-y');
      i += 1;
      continue;
    }
    if (arg === '--bg-radius-px') {
      opts.bgRadiusPx = parseNumberStrict(nextValue(i, arg), '--bg-radius-px');
      i += 1;
      continue;
    }
    if (arg === '--background-constant') {
      opts.backgroundConstant = parseNumberStrict(nextValue(i, arg), '--background-constant');
      i += 1;
      continue;
    }
    if (arg === '--drift-correction') {
      opts.driftCorrection = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--time-column') {
      opts.timeColumn = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--bleach-column') {
      opts.bleachColumn = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--reference-column') {
      opts.referenceColumn = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--background-column') {
      opts.backgroundColumn = nextValue(i, arg);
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
  if (!['auto', 'single_exp', 'double_exp', 'soumpasis'].includes(opts.model)) {
    throw new Error(`Unsupported --model "${opts.model}" (expected auto, single_exp, double_exp, or soumpasis)`);
  }
  if (!['double', 'fullscale', 'single'].includes(opts.normalization)) {
    throw new Error(`Unsupported --normalization "${opts.normalization}" (expected double, fullscale, or single)`);
  }
  if (opts.bleachFrame !== 'auto' && (!Number.isInteger(opts.bleachFrame) || opts.bleachFrame < 1)) {
    throw new Error(`--bleach-frame must be "auto" or an integer >= 1 (got ${opts.bleachFrame})`);
  }
  if (opts.bleachDelaySec < 0) {
    throw new Error(`--bleach-delay must be >= 0 (got ${opts.bleachDelaySec})`);
  }
  if (opts.bleachRadiusUm !== null && !(opts.bleachRadiusUm > 0)) {
    throw new Error(`--bleach-radius-um must be positive (got ${opts.bleachRadiusUm})`);
  }
  if (opts.frameIntervalSec !== null && !(opts.frameIntervalSec > 0)) {
    throw new Error(`--frame-interval must be positive (got ${opts.frameIntervalSec})`);
  }
  if (opts.pixelSizeUm !== null && !(opts.pixelSizeUm > 0)) {
    throw new Error(`--pixel-size-um must be positive (got ${opts.pixelSizeUm})`);
  }
  if (opts.roiMask !== null && opts.roiMask.trim() === '') {
    throw new Error('--roi-mask path cannot be empty');
  }
  if (opts.roiMode !== null && !['auto', 'circle', 'mask'].includes(opts.roiMode)) {
    throw new Error(`Unsupported --roi-mode "${opts.roiMode}" (expected auto, circle, or mask)`);
  }
  if (opts.bleachRadiusPx !== null && !(opts.bleachRadiusPx >= 1.5)) {
    throw new Error(`--bleach-radius-px must be >= 1.5 (got ${opts.bleachRadiusPx})`);
  }
  if (opts.roiMode === 'circle' && (opts.bleachX === null || opts.bleachY === null || opts.bleachRadiusPx === null)) {
    throw new Error('--roi-mode circle requires --bleach-x, --bleach-y, and --bleach-radius-px');
  }
  if (!['whole_cell', 'whole_fov', 'circle', 'none'].includes(opts.referenceMode)) {
    throw new Error(`Unsupported --reference-mode "${opts.referenceMode}"`);
  }
  if (opts.refRadiusPx !== null && !(opts.refRadiusPx >= 1.5)) {
    throw new Error(`--ref-radius-px must be >= 1.5 (got ${opts.refRadiusPx})`);
  }
  if (opts.referenceMode === 'circle' && (opts.refX === null || opts.refY === null || opts.refRadiusPx === null)) {
    throw new Error('--reference-mode circle requires --ref-x, --ref-y, and --ref-radius-px');
  }
  if (!['auto', 'circle', 'constant', 'none'].includes(opts.backgroundMode)) {
    throw new Error(`Unsupported --background-mode "${opts.backgroundMode}"`);
  }
  if (opts.bgRadiusPx !== null && !(opts.bgRadiusPx >= 1.5)) {
    throw new Error(`--bg-radius-px must be >= 1.5 (got ${opts.bgRadiusPx})`);
  }
  if (opts.backgroundMode === 'circle' && (opts.bgX === null || opts.bgY === null || opts.bgRadiusPx === null)) {
    throw new Error('--background-mode circle requires --bg-x, --bg-y, and --bg-radius-px');
  }
  if (opts.backgroundConstant < 0) {
    throw new Error(`--background-constant must be >= 0 (got ${opts.backgroundConstant})`);
  }
  if (!['none', 'rigid'].includes(opts.driftCorrection)) {
    throw new Error(`Unsupported --drift-correction "${opts.driftCorrection}" (expected none or rigid)`);
  }
  if (opts.report !== null && opts.report.trim() === '') {
    throw new Error('--report path cannot be empty');
  }
}

function loadFrapMovieNode(bytes, opts) {
  const stack = readTiffStackNode(bytes);
  const ome = stack.ome;
  const ij = stack.imagej;

  if (ome) {
    if (ome.sizeC > 1) {
      throw new Error(`Multi-channel OME-TIFF (SizeC=${ome.sizeC}) is not supported; supply a single-channel FRAP stack.`);
    }
    if (ome.sizeZ > 1 && ome.sizeT > 1) {
      throw new Error(`4D OME-TIFF (SizeZ=${ome.sizeZ}, SizeT=${ome.sizeT}) is not supported; supply a 2D+T movie.`);
    }
    if (ome.sizeZ > 1 && ome.sizeT === 1) {
      throw new Error(`3D Z-stack OME-TIFF (SizeZ=${ome.sizeZ}, SizeT=1) has no time axis.`);
    }
  } else if (ij) {
    if (ij.sizeC > 1) {
      throw new Error(`Multi-channel ImageJ TIFF (channels=${ij.sizeC}) is not supported.`);
    }
    if (ij.sizeZ > 1 && ij.sizeT > 1) {
      throw new Error(`4D ImageJ hyperstack (slices=${ij.sizeZ}, frames=${ij.sizeT}) is not supported.`);
    }
    if (ij.sizeZ > 1 && ij.sizeT === 1 && !ij.unlabelledStack) {
      throw new Error(`3D ImageJ Z-stack (slices=${ij.sizeZ}, frames=1) has no time axis.`);
    }
  }

  const nFrames = stack.pages;
  if (nFrames < 7) {
    throw new Error(`FRAP movie has only ${nFrames} frame(s); at least 7 frames are required.`);
  }

  const warnings = [];
  let pixelSizeUm = null;
  let pixelAnisotropic = false;
  if (opts.pixelSizeUm !== null) {
    pixelSizeUm = opts.pixelSizeUm;
  } else if (stack.pixelSize?.x && stack.pixelSize?.y) {
    const dx = stack.pixelSize.x;
    const dy = stack.pixelSize.y;
    const ratio = Math.max(dx, dy) / Math.min(dx, dy);
    if (ratio > 1.05) {
      pixelAnisotropic = true;
      warnings.push(
        `Anisotropic pixel spacing (${dx.toFixed(4)} x ${dy.toFixed(4)} um, ratio ${ratio.toFixed(2)}:1); Soumpasis circular-disk D will be suppressed.`,
      );
    }
    pixelSizeUm = Math.sqrt(dx * dy);
  } else if (stack.pixelSize?.x) {
    pixelSizeUm = stack.pixelSize.x;
  }

  let timeSec = null;
  let timeSource = 'unknown';
  if (opts.frameIntervalSec !== null) {
    timeSec = Float64Array.from({ length: nFrames }, (_, i) => i * opts.frameIntervalSec);
    timeSource = 'override';
  } else {
    const planeTimes = parseOmePlaneTimes(stack.description, nFrames);
    if (planeTimes) {
      timeSec = planeTimes;
      timeSource = 'ome_plane_delta_t';
    } else if (Number.isFinite(stack.frameInterval) && stack.frameInterval > 0) {
      timeSec = Float64Array.from({ length: nFrames }, (_, i) => i * stack.frameInterval);
      timeSource = ome?.frameInterval ? 'ome_time_increment' : 'imagej_finterval';
    } else {
      throw new Error(
        'TIFF does not record frame timestamps (OME Plane DeltaT, TimeIncrement, or ImageJ finterval); specify --frame-interval <sec>.',
      );
    }
  }

  return {
    data: stack.data,
    width: stack.width,
    height: stack.height,
    frames: nFrames,
    timeSec,
    timeSource,
    pixelSizeUm,
    pixelAnisotropic,
    warnings,
  };
}

function loadRoiMaskNode(bytes, expectedWidth, expectedHeight) {
  const stack = readTiffStackNode(bytes);
  if (stack.pages !== 1) {
    throw new Error(`ROI label mask TIFF must be a single 2D image (got ${stack.pages} pages).`);
  }
  if (stack.width !== expectedWidth || stack.height !== expectedHeight) {
    throw new Error(
      `ROI label mask dimensions (${stack.width}x${stack.height}) do not match movie dimensions (${expectedWidth}x${expectedHeight}).`,
    );
  }
  const labels = new Uint16Array(stack.width * stack.height);
  for (let i = 0; i < labels.length; i += 1) {
    const v = stack.data[i];
    if (!Number.isFinite(v) || v < 0 || v > 65535 || Math.abs(v - Math.round(v)) > 1e-6) {
      throw new Error('ROI label mask TIFF must contain integer labels in [0, 65535].');
    }
    labels[i] = Math.round(v);
  }
  return labels;
}

function buildCompactSummary(result) {
  const compactModels = {};
  for (const id of ['single_exp', 'double_exp', 'soumpasis']) {
    const m = result.models[id];
    compactModels[id] = {
      identifiable: m.identifiable,
      params: m.params,
      yInf: m.yInf,
      halfTimeSec: m.halfTimeSec,
      halfTimeSeSec: m.halfTimeSeSec,
      mobileFraction: m.mobileFraction,
      mobileFractionSe: m.mobileFractionSe,
      immobileFraction: m.immobileFraction,
      diffusionUm2PerSec: m.diffusionUm2PerSec,
      diffusionSeUm2PerSec: m.diffusionSeUm2PerSec,
      r2: m.r2,
      rmse: m.rmse,
      aicc: m.aicc,
      deltaAicc: m.deltaAicc,
      deltaAiccVsNull: m.deltaAiccVsNull,
      lag1Autocorr: m.lag1Autocorr,
      identifiabilityNotes: m.identifiabilityNotes,
    };
  }
  return {
    sourceKind: result.sourceKind,
    bleachFrame: result.bleachFrame,
    bleachTimeSec: result.bleachTimeSec,
    bleachDelaySec: result.bleachDelaySec,
    bleachRadiusUm: result.bleachRadiusUm,
    geometryValidForSoumpasis: result.geometryValidForSoumpasis,
    normalization: result.normalization,
    qc: result.qc,
    requestedModel: result.requestedModel,
    selectedModel: result.selectedModel,
    models: compactModels,
    roiSummary: result.roiSummary ?? null,
    tableMeta: result.tableMeta ?? null,
    warnings: result.warnings,
  };
}

function runSelfCheck() {
  // Exact single-exponential synthetic recovery: y0=0.2, A=0.65 (Mf=0.8125), k=0.1 s^-1 -> t_1/2 = ln(2)/0.1 = 6.9315 s
  const kTrue = 0.1;
  const rows = ['time_s,bleach,reference,background'];
  for (let i = 0; i < 60; i += 1) {
    const t = i * 1.0;
    const bg = 10;
    const ref = 1000 * Math.exp(-0.002 * t) + bg;
    const norm = i < 5 ? 1.0 : 0.2 + 0.65 * (1 - Math.exp(-kTrue * (t - 5.0)));
    const bleach = norm * (ref - bg) + bg;
    rows.push(`${t.toFixed(2)},${bleach.toFixed(4)},${ref.toFixed(4)},${bg.toFixed(2)}`);
  }
  const res = analyzeFrapTable(new TextEncoder().encode(`${rows.join('\n')}\n`), { model: 'single_exp' });
  const m = res.models.single_exp;
  const expectedTHalf = Math.LN2 / kTrue;
  if (Math.abs(m.halfTimeSec - expectedTHalf) > 1e-3) {
    throw new Error(`Self-check t_1/2 mismatch: expected ${expectedTHalf.toFixed(4)}, got ${m.halfTimeSec}`);
  }
  if (Math.abs(m.mobileFraction - 0.8125) > 1e-3) {
    throw new Error(`Self-check Mf mismatch: expected 0.8125, got ${m.mobileFraction}`);
  }
  const report = {
    ok: true,
    tool: 'frap-kinetics',
    version: PACKAGE_JSON.version,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckHalfTimeSec: Number(m.halfTimeSec.toFixed(4)),
    selfCheckMobileFraction: Number(m.mobileFraction.toFixed(4)),
    selfCheckR2: Number(m.r2.toFixed(6)),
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
    throw new Error('Expected exactly one input file path (.tif/.tiff movie or .csv/.tsv curve)');
  }
  if (!opts.outDir || opts.outDir.trim() === '') {
    throw new Error('Missing required output directory (-o / --out-dir)');
  }
  validateCliOptions(opts);

  const inputPath = resolve(positional[0]);
  const maskPath = opts.roiMask ? resolve(opts.roiMask) : null;
  const outDir = resolve(opts.outDir);
  const isMovie = isTiffFileName(inputPath);

  const metricsCsvPath = join(outDir, 'metrics.csv');
  const curvesCsvPath = join(outDir, 'curves.csv');
  const roiMaskOutPath = join(outDir, 'roi_mask.tif');
  const provenancePath = join(outDir, 'provenance.json');
  const plannedOutputs = [metricsCsvPath, curvesCsvPath, provenancePath];
  if (isMovie) plannedOutputs.push(roiMaskOutPath);

  assertSafeReportPath(opts.report, [inputPath, maskPath], plannedOutputs);

  const rawBytes = new Uint8Array(readFileSync(inputPath));
  let result;
  let roiMaskBytes = null;

  if (isMovie) {
    const movie = loadFrapMovieNode(rawBytes, opts);
    const effectiveRoiMode = opts.roiMode ?? (maskPath ? 'mask' : 'auto');
    let labelMask = null;
    if (effectiveRoiMode === 'mask') {
      if (!maskPath) {
        throw new Error('--roi-mode mask requires --roi-mask <mask.tif>');
      }
      labelMask = loadRoiMaskNode(new Uint8Array(readFileSync(maskPath)), movie.width, movie.height);
    }
    result = analyzeFrapMovie(movie, {
      model: opts.model,
      normalization: opts.normalization,
      bleachFrame: opts.bleachFrame,
      bleachDelaySec: opts.bleachDelaySec,
      bleachRadiusUm: opts.bleachRadiusUm,
      roiMode: effectiveRoiMode,
      labelMask,
      bleachX: opts.bleachX,
      bleachY: opts.bleachY,
      bleachRadiusPx: opts.bleachRadiusPx,
      referenceMode: opts.referenceMode,
      refX: opts.refX,
      refY: opts.refY,
      refRadiusPx: opts.refRadiusPx,
      backgroundMode: opts.backgroundMode,
      bgX: opts.bgX,
      bgY: opts.bgY,
      bgRadiusPx: opts.bgRadiusPx,
      backgroundConstant: opts.backgroundConstant,
      driftCorrection: opts.driftCorrection,
    });
    result.warnings = [...new Set([...movie.warnings, ...result.warnings])];
    if (result.bitmask) {
      roiMaskBytes = writeTiffStackNode({
        width: movie.width,
        height: movie.height,
        data: result.bitmask,
        description:
          'FRAP Kinetics lossless ROI bitmask: bit 0 (1)=Bleach, bit 1 (2)=Reference, bit 2 (4)=Background; 3=Bleach and Reference overlap.',
      });
    }
  } else {
    result = analyzeFrapTable(rawBytes, {
      model: opts.model,
      normalization: opts.normalization,
      bleachFrame: opts.bleachFrame,
      bleachDelaySec: opts.bleachDelaySec,
      bleachRadiusUm: opts.bleachRadiusUm,
      timeColumn: opts.timeColumn ?? undefined,
      bleachColumn: opts.bleachColumn ?? undefined,
      referenceColumn: opts.referenceColumn ?? undefined,
      backgroundColumn: opts.backgroundColumn ?? undefined,
    });
    if (maskPath) {
      result.warnings = [
        ...result.warnings,
        'Supplied --roi-mask was ignored because the primary input is a tabular CSV/TSV curve.',
      ];
    }
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(metricsCsvPath, formatMetricsCsv(result), 'utf8');
  writeFileSync(curvesCsvPath, formatCurvesCsv(result), 'utf8');
  if (roiMaskBytes) {
    writeFileSync(roiMaskOutPath, roiMaskBytes);
  }

  const summary = buildCompactSummary(result);
  const outputs = {
    metricsCsv: metricsCsvPath,
    curvesCsv: curvesCsvPath,
    ...(roiMaskBytes ? { roiMaskTif: roiMaskOutPath } : {}),
    provenance: provenancePath,
  };
  const provenance = {
    tool: 'frap-kinetics',
    version: PACKAGE_JSON.version,
    timestamp: new Date().toISOString(),
    inputs: {
      primary: inputPath,
      ...(maskPath ? { roiMask: maskPath } : {}),
    },
    parameters: {
      model: opts.model,
      normalization: opts.normalization,
      bleachFrame: opts.bleachFrame,
      bleachDelaySec: opts.bleachDelaySec,
      bleachRadiusUm: opts.bleachRadiusUm,
      frameIntervalSec: opts.frameIntervalSec,
      pixelSizeUm: opts.pixelSizeUm,
      roiMode: opts.roiMode,
      bleachX: opts.bleachX,
      bleachY: opts.bleachY,
      bleachRadiusPx: opts.bleachRadiusPx,
      referenceMode: opts.referenceMode,
      refX: opts.refX,
      refY: opts.refY,
      refRadiusPx: opts.refRadiusPx,
      backgroundMode: opts.backgroundMode,
      bgX: opts.bgX,
      bgY: opts.bgY,
      bgRadiusPx: opts.bgRadiusPx,
      backgroundConstant: opts.backgroundConstant,
      driftCorrection: opts.driftCorrection,
      timeColumn: opts.timeColumn,
      bleachColumn: opts.bleachColumn,
      referenceColumn: opts.referenceColumn,
      backgroundColumn: opts.backgroundColumn,
    },
    summary,
  };
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');

  const report = {
    ok: true,
    tool: 'frap-kinetics',
    version: PACKAGE_JSON.version,
    inputs: provenance.inputs,
    parameters: provenance.parameters,
    outputs,
    summary,
  };
  if (opts.report) {
    const reportAbs = resolve(opts.report);
    mkdirSync(dirname(reportAbs), { recursive: true });
    writeFileSync(reportAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  const sel = result.selectedModel !== 'none' ? result.models[result.selectedModel] : null;
  const info = sel
    ? `selected=${result.selectedModel}, t1/2=${sel.halfTimeSec?.toFixed(3)} s, Mf=${sel.mobileFraction?.toFixed(4)}`
    : 'selected=none';
  process.stdout.write(`frap-kinetics: ${result.sourceKind} (${info}) -> ${outDir}\n`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
