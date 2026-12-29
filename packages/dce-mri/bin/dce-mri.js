#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { spgrSettings, analyzeDceMri, buildParkerAif, convolveAifAtFrames } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: dce-mri DCE_4D.nii[.gz] TIMING.csv OUTPUT_DIR [options]
       dce-mri DCE_4D.nii[.gz] OUTPUT_DIR --dt-s N [options]
       dce-mri DCE_4D.nii[.gz] OUTPUT_DIR --frame-times-s T0,T1,... [options]
       dce-mri self-check

Dynamic contrast-enhanced MRI pharmacokinetic modelling (Extended Tofts, Tofts, Patlak, iAUC).

Options:
  --mask FILE                Optional 3D integer ROI mask / atlas (NIfTI)
  --t10-map FILE             Optional 3D native T10 map in ms (NIfTI, spgr mode)
  --dt-s N                   Uniform frame spacing in seconds when TIMING.csv is omitted
  --frame-times-s LIST       Comma-separated frame times in seconds when TIMING.csv is omitted
  --model NAME               ExtendedTofts (default), Tofts, Patlak, or iAUC
  --signal-mode MODE         spgr (default), relative, or concentration
  --aif-source MODE          parker (default) or csv
  --bolus-arrival-s N        Bolus arrival time in seconds (default 20)
  --skip-frames N            Initial frames skipped before baseline (default 1)
  --baseline-frames N        Pre-contrast baseline frame count (default 5)
  --baseline-floor N         Minimum baseline signal floor (default 10)
  --tr-ms N                  RF excitation spacing TR in ms (SPGR, 0 or omitted = sidecar RepetitionTimeExcitation)
  --flip-angle-deg N         Flip angle in degrees (SPGR, 0 or omitted = sidecar FlipAngle)
  --t10-ms N                 Scalar native T10 in ms when --t10-map omitted (default 1500)
  --relaxivity N             Contrast r1 relaxivity in 1/(mM s) (default 3.7)
  --hct N                    Arterial hematocrit for Parker AIF (default 0.42)
  --dose-scale N             Contrast dose scale relative to 0.1 mmol/kg (default 1.0)
  --kep-min N                Minimum kep in 1/min (default 0.02)
  --kep-max N                Maximum kep in 1/min (default 5.0)
  --patlak-start-s N         Patlak regression start time in s (default 20)
  --patlak-end-s N           Patlak regression end time in s (0 = scan end)
  --iauc-window-s N          iAUC integration window after bolus arrival in s (default 60)
  --min-r2 N                 Minimum voxel fit R^2 (default 0.5)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function numOpt(raw, def, name) {
  if (raw === undefined) return def;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} must be a finite number (got empty string).`);
  const v = Number(trimmed);
  if (!Number.isFinite(v)) throw new Error(`${name} must be finite (got "${raw}").`);
  return v;
}

function intOpt(raw, def, name) {
  const v = numOpt(raw, def, name);
  if (!Number.isInteger(v)) throw new Error(`${name} must be an integer (got "${raw}").`);
  return v;
}

function optPath(raw, name) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error(`${name} path must not be empty.`);
  return resolve(trimmed);
}

function detectDelimiter(text) {
  let inQuotes = false;
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === '\r' || ch === '\n') {
      break;
    } else if (ch === '\t') {
      tabs += 1;
    } else if (ch === ',') {
      commas += 1;
    } else if (ch === ';') {
      semis += 1;
    }
  }
  if (tabs > 0 && commas === 0) return '\t';
  if (semis > 0 && commas === 0) return ';';
  return ',';
}

function parseDelimitedText(text, delim) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  let fieldQuoted = false;
  let afterClosingQuote = false;
  let fieldStarted = false;

  const pushCell = () => {
    row.push(fieldQuoted ? cur.trim() : cur.trim());
    cur = '';
    fieldQuoted = false;
    afterClosingQuote = false;
    fieldStarted = false;
  };
  const pushRow = () => {
    pushCell();
    if (row.length === 1 && row[0] === '') {
      row = [];
      return;
    }
    if (!row[0].startsWith('#')) rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        cur += ch;
      }
    } else if (afterClosingQuote) {
      if (ch === delim) {
        pushCell();
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') i += 1;
        pushRow();
      } else if (ch === '\n') {
        pushRow();
      } else if (ch === ' ' || ch === '\t') {
        // trailing horizontal whitespace after closing quote
      } else {
        throw new Error(`Unexpected character "${ch}" after closing quote in timing table.`);
      }
    } else if (ch === '"') {
      if (fieldStarted && cur.trim() !== '') {
        throw new Error('Malformed unescaped quote inside timing table field.');
      }
      cur = '';
      inQuotes = true;
      fieldQuoted = true;
      fieldStarted = true;
    } else if (ch === delim) {
      pushCell();
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      pushRow();
    } else if (ch === '\n') {
      pushRow();
    } else {
      cur += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) throw new Error('Unterminated quote in timing table.');
  if (fieldStarted || row.length > 0) pushRow();
  return rows;
}

function parseTimingCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const firstNonComment = clean
    .split(/\r?\n/)
    .find((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (!firstNonComment) {
    throw new Error('Timing CSV/TSV must contain a header row and at least 6 data rows.');
  }
  const delim = detectDelimiter(clean.slice(clean.indexOf(firstNonComment)));
  const parsed = parseDelimitedText(clean, delim);
  if (parsed.length < 2) {
    throw new Error('Timing CSV/TSV must contain a header row and at least 6 data rows.');
  }
  const headers = parsed[0];
  const timeCols = headers
    .map((h, idx) => (['time_s', 'time_sec', 'time'].includes(h.toLowerCase()) ? idx : -1))
    .filter((idx) => idx >= 0);
  if (timeCols.length === 0) {
    throw new Error(`Timing table header must include a "time_s" column (found: ${headers.join(', ')}).`);
  }
  if (timeCols.length > 1) {
    throw new Error(`Timing table header contains duplicate time columns (${headers.join(', ')}).`);
  }
  const timeIdx = timeCols[0];
  const cpCols = headers
    .map((h, idx) => (['cp_mm', 'aif_mm', 'cp', 'aif'].includes(h.toLowerCase()) ? idx : -1))
    .filter((idx) => idx >= 0);
  if (cpCols.length > 1) {
    throw new Error(`Timing table header contains duplicate AIF columns (${headers.join(', ')}).`);
  }
  const cpIdx = cpCols.length === 1 ? cpCols[0] : -1;

  const rows = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const cells = parsed[i];
    if (cells.length !== headers.length) {
      throw new Error(`Timing row ${i + 1} has ${cells.length} column(s), expected ${headers.length}.`);
    }
    if (cells[timeIdx] === '') {
      throw new Error(`Row ${i} has a blank time_s value.`);
    }
    const row = { time_s: cells[timeIdx] };
    if (cpIdx >= 0 && cells[cpIdx] !== '') row.cp_mM = cells[cpIdx];
    rows.push(row);
  }
  return rows;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function runSelfCheck() {
  const T = 60;
  const dtS = 5;
  const timingRows = [];
  const timeMin = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    timingRows.push({ time_s: t * dtS });
    timeMin[t] = (t * dtS) / 60;
  }
  const aif = buildParkerAif(timeMin, { bolusArrivalS: 20, hct: 0.42, doseScale: 1.0 });
  const trueKt = 0.2;
  const trueVe = 0.25;
  const trueVp = 0.05;
  const conv = convolveAifAtFrames(aif, trueKt / trueVe);
  const nVox = 8;
  const dceData = new Float32Array(nVox * T);
  for (let t = 0; t < T; t += 1) {
    const c = trueVp * aif.cpAtFrames[t] + trueKt * conv[t];
    for (let i = 0; i < nVox; i += 1) dceData[t * nVox + i] = c;
  }
  const res = analyzeDceMri({
    dceData,
    timingRows,
    expectedFrames: T,
    model: 'ExtendedTofts',
    signalMode: 'concentration',
    aifSource: 'parker',
    bolusArrivalS: 20,
    minR2: 0.9,
  });
  const kt = res.roiResults[0]?.roiCurveFit?.ktrans;
  const ve = res.roiResults[0]?.roiCurveFit?.ve;
  const vp = res.roiResults[0]?.roiCurveFit?.vp;
  if (!(Math.abs(kt - trueKt) < 1e-3 && Math.abs(ve - trueVe) < 2e-3 && Math.abs(vp - trueVp) < 1e-3)) {
    throw new Error(`DCE-MRI self-check failed (got Ktrans=${kt}, ve=${ve}, vp=${vp})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckKtrans: Number(kt.toFixed(5)),
    selfCheckVe: Number(ve.toFixed(5)),
    selfCheckVp: Number(vp.toFixed(5)),
  };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      mask: { type: 'string' },
      't10-map': { type: 'string' },
      'dt-s': { type: 'string' },
      'frame-times-s': { type: 'string' },
      model: { type: 'string' },
      'signal-mode': { type: 'string' },
      'aif-source': { type: 'string' },
      'bolus-arrival-s': { type: 'string' },
      'skip-frames': { type: 'string' },
      'baseline-frames': { type: 'string' },
      'baseline-floor': { type: 'string' },
      'tr-ms': { type: 'string' },
      'flip-angle-deg': { type: 'string' },
      't10-ms': { type: 'string' },
      relaxivity: { type: 'string' },
      hct: { type: 'string' },
      'dose-scale': { type: 'string' },
      'kep-min': { type: 'string' },
      'kep-max': { type: 'string' },
      'patlak-start-s': { type: 'string' },
      'patlak-end-s': { type: 'string' },
      'iauc-window-s': { type: 'string' },
      'min-r2': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(0);
  }
  if (positionals[0] === 'self-check') {
    if (positionals.length !== 1) throw new Error('self-check accepts no extra arguments.');
    console.log(JSON.stringify(runSelfCheck(), null, 2));
    process.exit(0);
  }
  if (positionals.length !== 2 && positionals.length !== 3) {
    console.error('Error: expected DCE_4D.nii[.gz] TIMING.csv OUTPUT_DIR (or DCE_4D.nii[.gz] OUTPUT_DIR with --dt-s or --frame-times-s)');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const dcePath = resolve(positionals[0]);
  const timingPath = positionals.length === 3 ? resolve(positionals[1]) : null;
  const outputDir = resolve(positionals[positionals.length - 1]);
  const dtS = values['dt-s'] !== undefined ? numOpt(values['dt-s'], null, '--dt-s') : null;
  const frameTimesRaw = values['frame-times-s'] !== undefined ? String(values['frame-times-s']).trim() : '';
  if (dtS !== null && dtS <= 0) {
    throw new Error(`--dt-s must be > 0 (got ${dtS}).`);
  }
  if (!timingPath && !frameTimesRaw && dtS === null) {
    console.error('Error: TIMING.csv omitted; supply --dt-s or --frame-times-s.');
    process.exit(2);
  }
  const maskPath = optPath(values.mask, '--mask');
  const t10MapPath = optPath(values['t10-map'], '--t10-map');
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const model = values.model ?? 'ExtendedTofts';
  const signalMode = values['signal-mode'] ?? 'spgr';
  const aifSource = values['aif-source'] ?? 'parker';
  const bolusArrivalS = numOpt(values['bolus-arrival-s'], 20, '--bolus-arrival-s');
  const skipFrames = intOpt(values['skip-frames'], 1, '--skip-frames');
  const baselineFrames = intOpt(values['baseline-frames'], 5, '--baseline-frames');
  const baselineFloor = numOpt(values['baseline-floor'], 10, '--baseline-floor');
  let trMs = numOpt(values['tr-ms'], 0, '--tr-ms');
  let flipAngleDeg = numOpt(values['flip-angle-deg'], 0, '--flip-angle-deg');
  if (signalMode === 'spgr' && (!trMs || !flipAngleDeg)) {
    const path = join(dirname(dcePath), stripNiftiExt(basename(dcePath)) + '.json');
    try {
      const scan = spgrSettings(JSON.parse(await readFile(path, 'utf8')));
      trMs ||= scan.trMs;
      flipAngleDeg ||= scan.flipAngleDeg;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read SPGR sidecar ' + path + ': ' + error.message);
    }
  }
  const t10Ms = numOpt(values['t10-ms'], 1500, '--t10-ms');
  const relaxivity = numOpt(values.relaxivity, 3.7, '--relaxivity');
  const hct = numOpt(values.hct, 0.42, '--hct');
  const doseScale = numOpt(values['dose-scale'], 1.0, '--dose-scale');
  const kepMin = numOpt(values['kep-min'], 0.02, '--kep-min');
  const kepMax = numOpt(values['kep-max'], 5.0, '--kep-max');
  const patlakStartS = numOpt(values['patlak-start-s'], 20, '--patlak-start-s');
  const patlakEndS = numOpt(values['patlak-end-s'], 0, '--patlak-end-s');
  const iaucWindowS = numOpt(values['iauc-window-s'], 60, '--iauc-window-s');
  const minR2 = numOpt(values['min-r2'], 0.5, '--min-r2');

  if (skipFrames < 0) throw new Error(`--skip-frames must be >= 0 (got ${skipFrames}).`);
  if (baselineFrames < 1) throw new Error(`--baseline-frames must be >= 1 (got ${baselineFrames}).`);
  if (baselineFloor < 0) throw new Error(`--baseline-floor must be >= 0 (got ${baselineFloor}).`);
  if (signalMode === 'spgr') {
    if (!Number.isFinite(trMs) || trMs < 0.5 || trMs > 500) {
      throw new Error('Provide --tr-ms (0.5 to 500 ms) or RepetitionTimeExcitation in seconds in the matching JSON sidecar.');
    }
    if (!Number.isFinite(flipAngleDeg) || flipAngleDeg < 1 || flipAngleDeg > 89) {
      throw new Error('Provide --flip-angle-deg (1 to 89 degrees) or FlipAngle in the matching JSON sidecar.');
    }
  }
  if (t10Ms <= 0) throw new Error(`--t10-ms must be > 0 (got ${t10Ms}).`);
  if (relaxivity <= 0) throw new Error(`--relaxivity must be > 0 (got ${relaxivity}).`);
  if (bolusArrivalS < 0) throw new Error(`--bolus-arrival-s must be >= 0 (got ${bolusArrivalS}).`);
  if (hct < 0 || hct >= 0.85) throw new Error(`--hct must lie in [0, 0.85) (got ${hct}).`);
  if (doseScale <= 0) throw new Error(`--dose-scale must be > 0 (got ${doseScale}).`);
  if (kepMin <= 0 || kepMax <= kepMin) throw new Error(`--kep-min and --kep-max must satisfy 0 < kepMin < kepMax.`);
  if (patlakStartS < 0 || patlakEndS < 0) throw new Error(`--patlak-start-s and --patlak-end-s must be >= 0.`);
  if (iaucWindowS <= 0) throw new Error(`--iauc-window-s must be > 0 (got ${iaucWindowS}).`);

  const dceVol = readNifti4d(await readFile(dcePath));
  if (dceVol.frames < 6) {
    throw new Error(`Expected a 4D DCE volume with at least 6 frames (got ${dceVol.frames}).`);
  }
  let timingRows;
  if (timingPath) {
    timingRows = parseTimingCsv(await readFile(timingPath, 'utf8'));
  } else if (frameTimesRaw) {
    const parsedTimes = frameTimesRaw
      .split(/[,\s]+/)
      .filter(Boolean)
      .map((tok) => {
        const v = Number(tok);
        if (!Number.isFinite(v)) throw new Error(`--frame-times-s contains non-finite value "${tok}".`);
        return v;
      });
    if (parsedTimes.length !== dceVol.frames) {
      throw new Error(`--frame-times-s has ${parsedTimes.length} value(s), expected ${dceVol.frames} matching 4D DCE frames.`);
    }
    timingRows = parsedTimes.map((t) => ({ time_s: t }));
  } else {
    timingRows = Array.from({ length: dceVol.frames }, (_, idx) => ({ time_s: idx * dtS }));
  }

  let labels = null;
  if (maskPath) {
    const maskVol = readNifti4d(await readFile(maskPath), { asFloat64: true, allowUnitless: true });
    assertAlignedCompanion(dceVol, maskVol, 'ROI mask', { allowFrames: '3d' });
    labels = validateIntegerLabels(maskVol.data, 'ROI mask');
  }

  let t10Data = null;
  if (t10MapPath) {
    const t10Vol = readNifti4d(await readFile(t10MapPath));
    assertAlignedCompanion(dceVol, t10Vol, 'T10 map', { allowFrames: '3d' });
    t10Data = t10Vol.data;
  }

  const stem = stripNiftiExt(basename(dcePath));
  const planned = [
    join(outputDir, `${stem}_valid.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_curves.csv`),
    join(outputDir, `${stem}_provenance.json`),
  ];
  for (const mapKey of ['ktrans', 've', 'vp', 'kep', 'iauc', 'peak_conc', 'ttp_s', 'fit_r2']) {
    planned.push(join(outputDir, `${stem}_${mapKey}.nii.gz`));
  }
  await assertSafeReportPath(reportPath, [dcePath, timingPath, maskPath, t10MapPath], planned);

  const voxelVolumeMm3 = dceVol.voxelVolumeMm3;
  const res = analyzeDceMri({
    dceData: dceVol.data,
    timingRows,
    expectedFrames: dceVol.frames,
    labels,
    t10Data,
    voxelVolumeMm3,
    model,
    signalMode,
    aifSource,
    bolusArrivalS,
    skipFrames,
    baselineFrames,
    baselineFloor,
    trMs,
    flipAngleDeg,
    t10Ms,
    relaxivity,
    hct,
    doseScale,
    kepMin,
    kepMax,
    patlakStartS,
    patlakEndS,
    iaucWindowS,
    minR2,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];
  const addFloat = async (role, arr, descrip) => {
    if (!arr) return;
    const outPath = join(outputDir, `${stem}_${role}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, dceVol.dims, dceVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };

  await addFloat('ktrans', res.maps.ktrans, 'DCE Ktrans (1/min)');
  await addFloat('ve', res.maps.ve, 'DCE ve (fraction)');
  await addFloat('vp', res.maps.vp, 'DCE vp (fraction)');
  await addFloat('kep', res.maps.kep, 'DCE kep (1/min)');
  await addFloat('iauc', res.maps.iauc, 'DCE iAUC');
  await addFloat('peak_conc', res.maps.peak_conc, 'DCE Peak concentration');
  await addFloat('ttp_s', res.maps.ttp_s, 'DCE Time to peak (s)');
  await addFloat('fit_r2', res.maps.fit_r2, 'DCE Fit R^2');

  const validPath = join(outputDir, `${stem}_valid.nii.gz`);
  await writeFile(validPath, writeNifti3dUint8Gz(res.maps.valid, dceVol.dims, dceVol.headerTemplate, 'DCE Valid voxel mask'));
  files.push(validPath);
  artifacts.push({ role: 'valid', path: validPath, mediaType: 'application/x-nifti' });

  const metricRows = [
    'label,voxels,valid_voxels,volume_mm3,roi_ktrans_min1,roi_ve,roi_vp,roi_kep_min1,roi_iauc,roi_peak,roi_ttp_s,roi_r2,voxel_ktrans_mean,voxel_ktrans_sd,voxel_ve_mean,voxel_vp_mean,voxel_kep_mean,voxel_iauc_mean,voxel_r2_mean',
  ];
  for (const r of res.roiResults) {
    const f = r.roiCurveFit ?? {};
    metricRows.push([
      r.label,
      r.voxels,
      r.validVoxels,
      fmt(r.mm3, 4),
      fmt(f.ktrans),
      fmt(f.ve),
      fmt(f.vp),
      fmt(f.kep),
      fmt(f.iauc),
      fmt(f.peakConc),
      fmt(f.ttpS, 3),
      fmt(f.r2),
      fmt(r.ktransMean),
      fmt(r.ktransSd),
      fmt(r.veMean),
      fmt(r.vpMean),
      fmt(r.kepMean),
      fmt(r.iaucMean),
      fmt(r.r2Mean),
    ].join(','));
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const curveRows = ['label,frame,time_s,aif_cp,measured,fitted'];
  for (const row of res.curveRows) {
    curveRows.push([
      row.label,
      row.frame,
      fmt(row.timeS, 4),
      fmt(row.aif),
      fmt(row.measured),
      fmt(row.fitted),
    ].join(','));
  }
  const curvesPath = join(outputDir, `${stem}_curves.csv`);
  await writeFile(curvesPath, `${curveRows.join('\n')}\n`, 'utf8');
  files.push(curvesPath);
  artifacts.push({ role: 'curves', path: curvesPath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'dce-mri',
    model: res.model,
    signalMode: res.signalMode,
    aifSource: res.aifSource,
    usedMask: res.usedMask,
    usedT10Map: res.usedT10Map,
    dims: dceVol.dims,
    frames: dceVol.frames,
    inputs: {
      dce: basename(dcePath),
      timing: timingPath ? basename(timingPath) : (frameTimesRaw ? 'inline:frame-times-s' : `inline:dt=${dtS}s`),
      mask: maskPath ? basename(maskPath) : null,
      t10Map: t10MapPath ? basename(t10MapPath) : null,
    },
    voxelSummary: res.voxelSummary,
    roiResults: res.roiResults,
    ...(res.warnings?.length ? { warnings: res.warnings } : {}),
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = {
    schemaVersion: 1,
    app: 'dce-mri',
    operation: 'analyze',
    ok: true,
    output: outputDir,
    files,
    artifacts,
    provenance,
  };
  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
