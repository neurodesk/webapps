#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzePetKinetics, convolveExpLinear } from '../src/index.js';
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  readNifti4d,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dUint8Gz,
} from '../src/nifti-node.js';

const HELP = `Usage: pet-kinetics PET_4D.nii[.gz] LABELS_3D.nii[.gz] TIMING.csv OUTPUT_DIR [options]
       pet-kinetics self-check

Dynamic 4D PET reference-tissue pharmacokinetic modeling (SRTM, SRTM2, LoganRef, PatlakRef).

Options:
  --model NAME               SRTM (default), SRTM2, LoganRef, or PatlakRef
  --reference N              Integer atlas label ID of the reference region (default 6)
  --weighting MODE           duration-decay (default), duration, or uniform
  --half-life-min N          Radionuclide half-life in minutes for decay weighting (default 20.38)
  --t-star-min N             Graphical linearization start time t* in minutes (default 30)
  --k2prime-mode MODE        auto (default), fixed, or none
  --k2prime N                Fixed reference efflux k2' in 1/min (default 0.06)
  --theta3-min N             Minimum basis theta3 in 1/min (default 0.002)
  --theta3-max N             Maximum basis theta3 in 1/min (default 1.0)
  --min-r2 N                 Minimum voxel fit R^2 (default 0.5)
  --report FILE              Write structured JSON artifact report
  -h, --help                 Show this help`;

const NEGATIVE_VALUE_FLAGS = new Set([
  '--reference',
  '--half-life-min',
  '--t-star-min',
  '--k2prime',
  '--theta3-min',
  '--theta3-max',
  '--min-r2',
]);

function normalizeNegativeValueFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (NEGATIVE_VALUE_FLAGS.has(tok) && i + 1 < argv.length && /^-(\d|\.)/.test(argv[i + 1])) {
      out.push(`${tok}=${argv[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(tok);
  }
  return out;
}

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function numOpt(raw, def, name) {
  if (raw === undefined) return def;
  return parseStrictDecimal(raw, name);
}

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function intOpt(raw, def, name) {
  const v = numOpt(raw, def, name);
  if (!Number.isInteger(v)) throw new Error(`${name} must be an integer (got "${raw}").`);
  return v;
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
  let afterClosingQuote = false;
  let fieldStarted = false;

  const pushCell = () => {
    row.push(cur.trim());
    cur = '';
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

function parsePetTimingCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const firstNonComment = clean
    .split(/\r?\n/)
    .find((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (!firstNonComment) {
    throw new Error('PET timing CSV/TSV must contain a header row and at least 4 data rows.');
  }
  const delim = detectDelimiter(clean.slice(clean.indexOf(firstNonComment)));
  const parsed = parseDelimitedText(clean, delim);
  if (parsed.length < 2) {
    throw new Error('PET timing CSV/TSV must contain a header row and at least 4 data rows.');
  }
  const headers = parsed[0];
  const findUnique = (names, label) => {
    const matches = headers.map((h, idx) => (names.includes(h.toLowerCase()) ? idx : -1)).filter((i) => i >= 0);
    if (matches.length === 0) throw new Error(`PET timing table must include a "${label}" column (found: ${headers.join(', ')}).`);
    if (matches.length > 1) throw new Error(`PET timing table contains duplicate "${label}" columns.`);
    return matches[0];
  };
  const startIdx = findUnique(['start_s', 'frametimesstart', 'start_sec', 'start'], 'start_s');
  const durIdx = findUnique(['duration_s', 'frameduration', 'duration_sec', 'duration'], 'duration_s');

  const rows = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const cells = parsed[i];
    if (cells.length !== headers.length) {
      throw new Error(`Timing row ${i} has ${cells.length} column(s), expected ${headers.length}.`);
    }
    if (cells[startIdx] === '' || cells[durIdx] === '') {
      throw new Error(`Timing row ${i} has a blank start_s or duration_s value.`);
    }
    rows.push({ start_s: cells[startIdx], duration_s: cells[durIdx] });
  }
  return rows;
}

function fmt(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

function makeSyntheticPet(T = 24) {
  const timingRows = [];
  const midMin = new Float64Array(T);
  const dtS = 150;
  for (let t = 0; t < T; t += 1) {
    timingRows.push({ start_s: t * dtS, duration_s: dtS });
    midMin[t] = (t * dtS + 0.5 * dtS) / 60;
  }
  const refTac = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    const m = midMin[t];
    refTac[t] = 100 * (Math.exp(-0.04 * m) - Math.exp(-0.4 * m));
  }
  const r1 = 1.0;
  const k2 = 0.15;
  const bpNd = 1.5;
  const theta3 = k2 / (1 + bpNd);
  const conv = convolveExpLinear(refTac, midMin, theta3);
  const targetTac = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    targetTac[t] = r1 * refTac[t] + (k2 - r1 * theta3) * conv[t];
  }
  return { timingRows, refTac, targetTac, bpNd, r1 };
}

function runSelfCheck() {
  const { timingRows, refTac, targetTac, bpNd: trueBp, r1: trueR1 } = makeSyntheticPet(24);
  const T = timingRows.length;
  const N = 8;
  const labels = new Uint16Array([6, 6, 6, 6, 1, 1, 1, 1]);
  const petData = new Float32Array(T * N);
  for (let t = 0; t < T; t += 1) {
    for (let i = 0; i < N; i += 1) {
      petData[t * N + i] = labels[i] === 6 ? refTac[t] : targetTac[t];
    }
  }
  const res = analyzePetKinetics({
    petData,
    labels,
    timingRows,
    model: 'SRTM',
    reference: 6,
    weighting: 'uniform',
    minR2: 0.9,
  });
  const targetRow = res.roiResults.find((r) => r.label === 1);
  if (!(targetRow?.valid && Math.abs(targetRow.bpNd - trueBp) < 0.02 && Math.abs(targetRow.r1 - trueR1) < 0.02)) {
    throw new Error(`PET Kinetics self-check failed (got BPnd=${targetRow?.bpNd}, R1=${targetRow?.r1})`);
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    selfCheckBpNd: Number(targetRow.bpNd.toFixed(4)),
    selfCheckR1: Number(targetRow.r1.toFixed(4)),
  };
}

try {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === 'self-check') {
    if (rawArgv.length !== 1) throw new Error('self-check accepts no options or extra arguments.');
    console.log(JSON.stringify(runSelfCheck(), null, 2));
    process.exit(0);
  }
  const { values, positionals } = parseArgs({
    args: normalizeNegativeValueFlags(rawArgv),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      model: { type: 'string' },
      reference: { type: 'string' },
      weighting: { type: 'string' },
      'half-life-min': { type: 'string' },
      't-star-min': { type: 'string' },
      'k2prime-mode': { type: 'string' },
      k2prime: { type: 'string' },
      'theta3-min': { type: 'string' },
      'theta3-max': { type: 'string' },
      'min-r2': { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(0);
  }
  if (positionals[0] === 'self-check') {
    throw new Error('self-check accepts no options or extra arguments.');
  }
  if (positionals.length !== 4) {
    console.error('Error: expected PET_4D.nii[.gz] LABELS_3D.nii[.gz] TIMING.csv OUTPUT_DIR');
    process.exit(2);
  }

  if (values.report !== undefined && !String(values.report).trim()) {
    throw new Error('--report path must not be empty.');
  }

  const petPath = resolve(positionals[0]);
  const labelsPath = resolve(positionals[1]);
  const timingPath = resolve(positionals[2]);
  const outputDir = resolve(positionals[3]);
  const reportPath = values.report !== undefined ? resolve(values.report) : null;

  const model = values.model ?? 'SRTM';
  const reference = intOpt(values.reference, 6, '--reference');
  if (reference < 1 || reference > 65535) throw new Error(`--reference must be an integer in 1..65535 (got ${reference}).`);
  const weighting = values.weighting ?? 'duration-decay';
  const halfLifeMin = numOpt(values['half-life-min'], 20.38, '--half-life-min');
  if (halfLifeMin <= 0) throw new Error(`--half-life-min must be > 0 (got ${halfLifeMin}).`);
  const tStarMin = numOpt(values['t-star-min'], 30, '--t-star-min');
  if (tStarMin < 0) throw new Error(`--t-star-min must be >= 0 (got ${tStarMin}).`);
  const k2primeMode = values['k2prime-mode'] ?? 'auto';
  const k2prime = numOpt(values.k2prime, 0.06, '--k2prime');
  if (k2prime <= 0) throw new Error(`--k2prime must be > 0 (got ${k2prime}).`);
  const theta3Min = numOpt(values['theta3-min'], 0.002, '--theta3-min');
  const theta3Max = numOpt(values['theta3-max'], 1.0, '--theta3-max');
  if (!(theta3Min > 0 && theta3Max > theta3Min)) {
    throw new Error(`--theta3-min and --theta3-max must satisfy 0 < theta3Min < theta3Max.`);
  }
  const minR2 = numOpt(values['min-r2'], 0.5, '--min-r2');
  if (minR2 < 0 || minR2 > 1) {
    throw new Error(`--min-r2 must lie in [0, 1] (got ${minR2}).`);
  }

  const petVol = readNifti4d(await readFile(petPath));
  if (petVol.frames < 4) {
    throw new Error(`Expected a 4D dynamic PET volume with at least 4 frames (got ${petVol.frames}).`);
  }
  const labelVol = readNifti4d(await readFile(labelsPath), { asFloat64: true, allowUnitless: true });
  assertAlignedCompanion(petVol, labelVol, 'Label map', { allowFrames: '3d' });
  const labels = validateIntegerLabels(labelVol.data, 'Label map');
  const timingRows = parsePetTimingCsv(await readFile(timingPath, 'utf8'));

  const stem = stripNiftiExt(basename(petPath));
  const planned = [
    join(outputDir, `${stem}_valid.nii.gz`),
    join(outputDir, `${stem}_metrics.csv`),
    join(outputDir, `${stem}_tacs.csv`),
    join(outputDir, `${stem}_provenance.json`),
    ...['bp_nd', 'r1', 'dvr', 'ki_ref', 'v0', 'fit_r2'].map((k) => join(outputDir, `${stem}_${k}.nii.gz`)),
  ];
  await assertSafeReportPath(reportPath, [petPath, labelsPath, timingPath], planned);

  const res = analyzePetKinetics({
    petData: petVol.data,
    labels,
    timingRows,
    voxelVolumeMm3: petVol.voxelVolumeMm3,
    model,
    reference,
    weighting,
    halfLifeMin,
    tStarMin,
    k2primeMode,
    k2prime,
    theta3Min,
    theta3Max,
    minR2,
  });

  await mkdir(outputDir, { recursive: true });
  const files = [];
  const artifacts = [];
  const addFloat = async (role, arr, descrip) => {
    if (!arr) return;
    const outPath = join(outputDir, `${stem}_${role}.nii.gz`);
    await writeFile(outPath, writeNifti3dFloat32Gz(arr, petVol.dims, petVol.headerTemplate, descrip));
    files.push(outPath);
    artifacts.push({ role, path: outPath, mediaType: 'application/x-nifti' });
  };
  await addFloat('bp_nd', res.maps.bp_nd, 'PET BP_ND');
  await addFloat('r1', res.maps.r1, 'PET R1 relative delivery');
  await addFloat('dvr', res.maps.dvr, 'PET DVR');
  await addFloat('ki_ref', res.maps.ki_ref, 'PET Ki_ref (1/min)');
  await addFloat('v0', res.maps.v0, 'PET Patlak v0');
  await addFloat('fit_r2', res.maps.fit_r2, 'PET Fit R^2');

  const validPath = join(outputDir, `${stem}_valid.nii.gz`);
  await writeFile(validPath, writeNifti3dUint8Gz(res.maps.valid, petVol.dims, petVol.headerTemplate, 'PET Valid voxel mask'));
  files.push(validPath);
  artifacts.push({ role: 'valid', path: validPath, mediaType: 'application/x-nifti' });

  const metricRows = [
    'label,is_reference,voxels,volume_mm3,valid,bp_nd,r1,k2,k2prime,theta3,dvr,ki_ref,v0,intercept,r2,boundary_hit,reason',
  ];
  for (const r of res.roiResults) {
    metricRows.push([
      r.label,
      r.isReference,
      r.voxels,
      fmt(r.mm3, 4),
      r.valid,
      fmt(r.bpNd),
      fmt(r.r1),
      fmt(r.k2),
      fmt(r.k2prime),
      fmt(r.theta3),
      fmt(r.dvr),
      fmt(r.kiRef),
      fmt(r.v0),
      fmt(r.intercept),
      fmt(r.r2),
      r.boundaryHit,
      csvEscape(r.reason ?? ''),
    ].join(','));
  }
  const metricsPath = join(outputDir, `${stem}_metrics.csv`);
  await writeFile(metricsPath, `${metricRows.join('\n')}\n`, 'utf8');
  files.push(metricsPath);
  artifacts.push({ role: 'metrics', path: metricsPath, mediaType: 'text/csv' });

  const isGraphical = res.model === 'LoganRef' || res.model === 'PatlakRef';
  const tacRows = [isGraphical ? 'label,frame,mid_min,x,y,y_fit' : 'label,frame,mid_min,measured,fitted'];
  for (const row of res.tacRows) {
    if (isGraphical) {
      tacRows.push([row.label, row.frame, fmt(row.midMin, 4), fmt(row.x), fmt(row.y), fmt(row.yFit)].join(','));
    } else {
      tacRows.push([row.label, row.frame, fmt(row.midMin, 4), fmt(row.measured), fmt(row.fitted)].join(','));
    }
  }
  const tacsPath = join(outputDir, `${stem}_tacs.csv`);
  await writeFile(tacsPath, `${tacRows.join('\n')}\n`, 'utf8');
  files.push(tacsPath);
  artifacts.push({ role: 'tacs', path: tacsPath, mediaType: 'text/csv' });

  const provenance = {
    tool: 'pet-kinetics',
    model: res.model,
    reference: res.reference,
    weighting: res.weighting,
    halfLifeMin: res.halfLifeMin,
    tStarMin: res.tStarMin,
    k2primeMode: res.k2primeMode,
    resolvedK2prime: res.resolvedK2prime,
    dims: petVol.dims,
    frames: petVol.frames,
    inputs: {
      pet: basename(petPath),
      labels: basename(labelsPath),
      timing: basename(timingPath),
    },
    voxelSummary: res.voxelSummary,
    roiResults: res.roiResults,
    ...(res.warnings?.length ? { warnings: res.warnings } : {}),
  };
  const provPath = join(outputDir, `${stem}_provenance.json`);
  await writeFile(provPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  files.push(provPath);
  artifacts.push({ role: 'provenance', path: provPath, mediaType: 'application/json' });

  const report = { output: outputDir, files, artifacts, provenance };
  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
