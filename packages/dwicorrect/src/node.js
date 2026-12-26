// Node.js execution driver for @neurodesk/dwicorrect: native multi-threaded `shoreline`,
// MindGrab CPU brain masking, and PyHySCO WASM susceptibility field estimation.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadMindgrabCpu } from '@neurodesk/node-drivers/mindgrab';
import {
  createNiftiFromData,
  decodeNiftiBuffer,
  isValidNifti1,
  parseNiftiHeader,
  readNiftiFrames,
  sameNiftiGrid,
} from '@neurodesk/webapp-components/file-io/nifti';
import { binaryMask, readBrainMask } from '@neurodesk/webapp-components/file-io/brain-mask';
import packageJson from '../package.json' with { type: 'json' };
import { isReversePair, loadSdcCpu, phaseEncoding } from './sdc-cpu.js';
import {
  DEFAULT_READOUT_SECONDS,
  SESSION,
  acqpRow,
  assessCorrectionAlignment,
  confoundsTsv,
  defaultSettings,
  describeGridDifference,
  describeSeries,
  fieldmapSidecar,
  meanB0Data,
  outliersTsv,
  outputNames,
  readGradients,
  shorelineArgs,
  table,
} from './pipeline.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MINDGRAB_PACKAGE = import.meta.resolve('@brainchop/core/package.json');
export const MINDGRAB_VERSION = JSON.parse(await readFile(new URL(MINDGRAB_PACKAGE), 'utf8')).version;
const MASK_OPTIONS = Object.freeze({ model: 'mindgrab', mask: true, gzipOutput: false });

const exists = (p) => access(p).then(() => true, () => false);
const stemOf = (name) => name.replace(/\.(nii\.gz|[^.]*)$/i, '');

export function resolveShorelineExecutable() {
  const exeName = process.platform === 'win32' ? 'shoreline.exe' : 'shoreline';
  const candidates = [
    join(pkgRoot, 'native', exeName),
    resolve(pkgRoot, '..', '..', 'exes', 'dwi', 'target', 'release', exeName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Native shoreline executable not found (checked ${candidates.join(', ')}). Run "pnpm --filter @neurodesk/dwicorrect build".`);
}

export function resolveSdcWasmPath() {
  const candidates = [
    join(pkgRoot, 'native', 'sdc.wasm'),
    resolve(pkgRoot, '..', '..', 'packages', 'sdc', 'src', 'sdc.wasm'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`PyHySCO sdc.wasm not found (checked ${candidates.join(', ')}).`);
}

function runProcess(exe, args, { cwd, onLine = () => {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(exe, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout += s;
      for (const line of s.split(/\r?\n/)) if (line.trim()) onLine(line);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
      for (const line of s.split(/\r?\n/)) if (line.trim()) onLine(line);
    });
    child.on('error', (err) => rejectPromise(err));
    child.on('close', (code) => {
      resolvePromise({ status: code ?? 1, stdout, stderr });
    });
  });
}

async function discoverCompanions(input, { bval, bvec, sidecar } = {}) {
  const dir = dirname(resolve(input));
  const own = stemOf(basename(input));
  const entries = await readdir(dir).catch(() => []);
  const findCompanion = async (explicit, pattern, label) => {
    if (explicit) {
      if (!(await exists(explicit))) throw new Error(`${label} ${explicit} does not exist.`);
      return explicit;
    }
    const exact = entries.find((name) => pattern.test(name) && stemOf(name) === own);
    if (exact) return join(dir, exact);
    const matches = entries.filter((name) => pattern.test(name));
    if (matches.length === 1) return join(dir, matches[0]);
    return null;
  };
  return {
    bval: await findCompanion(bval, /(^|\.)bvals?$/i, '--bval'),
    bvec: await findCompanion(bvec, /(^|\.)bvecs?$/i, '--bvec'),
    sidecar: sidecar
      ? (await exists(sidecar) ? sidecar : (() => { throw new Error(`--sidecar ${sidecar} does not exist.`); })())
      : ((await exists(join(dir, `${own}.json`))) ? join(dir, `${own}.json`) : null),
  };
}

async function readNifti(filePath, role) {
  const buffer = await decodeNiftiBuffer(new Uint8Array(await readFile(filePath)));
  if (!isValidNifti1(buffer)) throw new Error(`${role} ${filePath} is not a valid NIfTI-1 file.`);
  return buffer;
}

function resolveAcquisition(sidecar, { phaseEncodingDirection, totalReadoutTime } = {}) {
  let pe = phaseEncodingDirection ?? sidecar?.PhaseEncodingDirection ?? null;
  let peAssumed = false;
  if (!pe) {
    const axis = String(sidecar?.PhaseEncodingAxis ?? '').trim();
    if (axis === 'i' || axis === 'j') {
      pe = `${axis}-`;
      peAssumed = true;
    } else {
      pe = 'j-';
      peAssumed = true;
    }
  }
  phaseEncoding(pe);

  let readout = Number(totalReadoutTime ?? sidecar?.TotalReadoutTime ?? sidecar?.EstimatedTotalReadoutTime);
  let readoutAssumed = false;
  if (!Number.isFinite(readout) || readout <= 0) {
    readout = DEFAULT_READOUT_SECONDS;
    readoutAssumed = true;
  }
  return { pe, peAssumed, readout, readoutAssumed };
}

function voxelSizes(affine) {
  return [0, 1, 2].map((j) => Math.hypot(affine[0][j], affine[1][j], affine[2][j]));
}

export async function checkInstallation() {
  const shorelineExe = resolveShorelineExecutable();
  const helpRes = await runProcess(shorelineExe, ['--help']);
  if (helpRes.status !== 0 && !/usage:\s*shoreline/i.test(`${helpRes.stdout}${helpRes.stderr}`)) {
    throw new Error(`shoreline --help failed (exit ${helpRes.status}): ${helpRes.stderr}`);
  }
  const sdcWasmPath = resolveSdcWasmPath();
  await loadSdcCpu(await readFile(sdcWasmPath));
  const mindgrab = await loadMindgrabCpu(MINDGRAB_PACKAGE);
  if (!mindgrab.MODELS?.mindgrab) {
    throw new Error('MindGrab CPU package does not expose the mindgrab model.');
  }
  return {
    ok: true,
    executable: process.execPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    version: packageJson.version,
    shoreline: shorelineExe,
    mindgrab: MINDGRAB_VERSION,
  };
}

export async function correctDwi({
  input,
  output,
  bval = null,
  bvec = null,
  sidecar = null,
  reverse = null,
  reverseSidecar = null,
  fieldmap = null,
  mask = null,
  phaseEncodingDirection = null,
  totalReadoutTime = null,
  multiband = null,
  model = null,
  eddyCurrents = null,
  iterations = null,
  replaceOutliers = true,
  outliers = null,
  sliceToVolume = false,
  threads = Math.max(1, Math.min(8, availableParallelism())),
  reportPath = null,
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('Provide a 4D DWI NIfTI file and an output directory.');
  const started = performance.now();
  const shorelineExe = resolveShorelineExecutable();
  const dwiBuffer = await readNifti(input, 'DWI');
  const dwiHeader = parseNiftiHeader(dwiBuffer);
  const dwiFrames = readNiftiFrames(dwiBuffer);
  if (dwiFrames.frames < 4) {
    throw new Error(`DWI Correct requires a 4D diffusion series (>= 4 volumes, got ${dwiFrames.frames}).`);
  }

  const paired = await discoverCompanions(input, { bval, bvec, sidecar });
  if (!paired.bval || !paired.bvec) {
    throw new Error('Missing companion .bval and .bvec files; pass --bval and --bvec or place them beside the DWI.');
  }
  const bvalText = await readFile(paired.bval, 'utf8');
  const bvecText = await readFile(paired.bvec, 'utf8');
  const sidecarObj = paired.sidecar ? JSON.parse(await readFile(paired.sidecar, 'utf8')) : {};
  const { bvals } = readGradients(bvalText, bvecText, dwiFrames.frames);

  const { pe, peAssumed, readout, readoutAssumed } = resolveAcquisition(sidecarObj, {
    phaseEncodingDirection,
    totalReadoutTime,
  });

  const effectiveSidecar = {
    ...sidecarObj,
    PhaseEncodingDirection: pe,
    TotalReadoutTime: readout,
  };
  const series = describeSeries({ bvals, sidecar: effectiveSidecar, dims: dwiFrames.dims });
  if (multiband !== null && multiband !== undefined) {
    const mb = Number(multiband);
    if (!Number.isInteger(mb) || mb < 1 || dwiFrames.dims[2] % mb !== 0) {
      throw new Error(`Multiband factor ${multiband} does not divide the ${dwiFrames.dims[2]} slices.`);
    }
    series.multiband = mb;
  }

  const defaults = defaultSettings(series);
  const settings = {
    model: model ?? defaults.model,
    eddyCurrents: eddyCurrents ?? defaults.eddyCurrents,
    iterations: iterations ?? defaults.iterations,
    replaceOutliers: replaceOutliers !== false,
    outliers: outliers ?? defaults.outliers,
    sliceToVolume: Boolean(sliceToVolume && series.sliceTiming),
  };

  const voxels = dwiFrames.dims[0] * dwiFrames.dims[1] * dwiFrames.dims[2];
  const meanB0 = meanB0Data(dwiFrames.data, voxels, dwiFrames.frames, bvals);
  const meanB0Nifti = createNiftiFromData(Float32Array.from(meanB0), dwiBuffer, { dims: dwiFrames.dims });

  let maskData;
  let maskSource;
  if (mask) {
    onProgress('Loading supplied brain mask');
    const maskBuf = await readNifti(mask, 'brain mask');
    maskData = await readBrainMask(maskBuf, dwiBuffer, { name: basename(mask), grid: 'image' });
    maskSource = 'supplied';
  } else {
    onProgress(`Extracting brain mask from mean b0 with MindGrab ${MINDGRAB_VERSION} (CPU)`);
    const mindgrab = await loadMindgrabCpu(MINDGRAB_PACKAGE);
    const extracted = await mindgrab.segment(new Uint8Array(meanB0Nifti), MASK_OPTIONS);
    if (!extracted?.mask) throw new Error('MindGrab did not return a brain mask.');
    maskData = binaryMask(readNiftiFrames(extracted.mask).data);
    maskSource = `mindgrab-${MINDGRAB_VERSION}-${extracted.backend}`;
  }
  const maskVoxels = maskData.reduce((sum, v) => sum + v, 0);
  if (!maskVoxels) throw new Error('Brain mask has no foreground voxels.');
  const maskNifti = createNiftiFromData(maskData, dwiBuffer, { dims: dwiFrames.dims });

  const workDir = await mkdtemp(join(tmpdir(), 'dwicorrect-work-'));
  try {
    await Promise.all([
      writeFile(join(workDir, SESSION.series), await readFile(input)),
      writeFile(join(workDir, SESSION.mask), gzipSync(new Uint8Array(maskNifti))),
      writeFile(join(workDir, SESSION.bvals), bvalText, 'utf8'),
      writeFile(join(workDir, SESSION.bvecs), bvecText, 'utf8'),
      writeFile(join(workDir, SESSION.sidecar), JSON.stringify(effectiveSidecar), 'utf8'),
      writeFile(join(workDir, SESSION.acqp), `${acqpRow(pe, readout, dwiHeader.affine)}\n`, 'utf8'),
      writeFile(join(workDir, SESSION.index), `${Array(dwiFrames.frames).fill(1).join(' ')}\n`, 'utf8'),
    ]);

    const inputWarnings = [];
    let fieldMode = 'none';
    let fieldBytesGz = null;
    let fieldSidecarObj = null;

    if (fieldmap) {
      const fmRaw = await readFile(fieldmap);
      const fmBuf = await decodeNiftiBuffer(new Uint8Array(fmRaw));
      const fmHdr = parseNiftiHeader(fmBuf);
      const isTopup = fmHdr.intentCode === 2016 || /_fieldcoef\.nii(\.gz)?$/i.test(basename(fieldmap));
      if (isTopup) {
        await writeFile(join(workDir, `${SESSION.topup}_fieldcoef.nii.gz`), fmRaw);
        fieldMode = 'topup';
      } else {
        await writeFile(join(workDir, SESSION.field), fmRaw);
        fieldMode = 'hz';
      }
    } else if (reverse) {
      const revSide = reverseSidecar ? JSON.parse(await readFile(reverseSidecar, 'utf8')) : null;
      const revPe = revSide?.PhaseEncodingDirection ?? null;
      if (!revPe || isReversePair(pe, revPe)) {
        const revBuf = await readNifti(reverse, 'reverse-PE b0');
        const revHeader = parseNiftiHeader(revBuf);
        const revFrames = readNiftiFrames(revBuf);
        if (sameNiftiGrid(revBuf, dwiBuffer, 0.01)) {
          onProgress('Estimating susceptibility field from reverse-PE b0 (PyHySCO)');
          const revMean = meanB0Data(revFrames.data, voxels, revFrames.frames, null);
          const { pyhysco } = await loadSdcCpu(await readFile(resolveSdcWasmPath()));
          const out = pyhysco(meanB0, revMean, dwiFrames.dims, voxelSizes(dwiHeader.affine), {
            phaseEncodingDirection: pe,
            totalReadoutTime: readout,
          });
          const fieldNifti = createNiftiFromData(Float32Array.from(out.field), dwiBuffer, { dims: dwiFrames.dims });
          fieldBytesGz = gzipSync(new Uint8Array(fieldNifti));
          await writeFile(join(workDir, SESSION.field), fieldBytesGz);
          fieldSidecarObj = fieldmapSidecar({ pe, readout, reverse: basename(reverse), version: packageJson.version });
          fieldMode = 'estimated';
        } else {
          const reason = describeGridDifference(
            { dims: revFrames.dims, affine: revHeader.affine },
            { dims: dwiFrames.dims, affine: dwiHeader.affine },
          );
          const warning = `Reverse-PE b0 ${basename(reverse)} not used (${reason}).`;
          onProgress(`Warning: ${warning}`);
          inputWarnings.push(warning);
        }
      }
    }

    const args = shorelineArgs({ settings, series, field: fieldMode, threads });
    onProgress(`Running native shoreline (${dwiFrames.frames} volumes, ${threads} threads)`);
    const res = await runProcess(shorelineExe, args, { cwd: workDir, onLine: onProgress });
    if (res.status !== 0) {
      throw new Error(`shoreline exited with code ${res.status}:\n${res.stderr || res.stdout}`);
    }

    const outBase = join(workDir, SESSION.out);
    const correctedBytes = await readFile(`${outBase}.nii.gz`);
    const outBvals = await readFile(`${outBase}.bvals`, 'utf8');
    const outBvecs = await readFile(`${outBase}.rotated_bvecs`, 'utf8');
    const parametersText = await readFile(`${outBase}.parameters`, 'utf8');
    const rmsText = await readFile(`${outBase}.movement_rms`, 'utf8');
    const outlierMapText = (await exists(`${outBase}.outlier_map`))
      ? await readFile(`${outBase}.outlier_map`, 'utf8')
      : null;
    const logText = (await exists(`${outBase}.log`))
      ? await readFile(`${outBase}.log`, 'utf8')
      : '';

    const correctedBuf = await decodeNiftiBuffer(new Uint8Array(correctedBytes));
    const correctedFrames = readNiftiFrames(correctedBuf);
    const alignment = assessCorrectionAlignment({
      before: dwiFrames.data,
      after: correctedFrames.data,
      voxels,
      frames: correctedFrames.frames,
      bvals,
      mask: maskData,
      parametersText,
    });
    for (const warning of alignment.warnings) onProgress(`Warning: ${warning}`);
    const allWarnings = [...inputWarnings, ...alignment.warnings];
    const correctedMeanB0 = meanB0Data(correctedFrames.data, voxels, correctedFrames.frames, bvals);
    const correctedMeanB0Gz = gzipSync(
      new Uint8Array(createNiftiFromData(Float32Array.from(correctedMeanB0), dwiBuffer, { dims: correctedFrames.dims })),
    );

    const seconds = Number(((performance.now() - started) / 1000).toFixed(1));
    const names = outputNames(basename(input));
    const outDir = resolve(output);
    await mkdir(outDir, { recursive: true });

    const outSidecar = {
      ...effectiveSidecar,
      SkullStripped: false,
      GeneratedBy: [{ Name: 'dwicorrect', Version: packageJson.version, CodeURL: 'https://github.com/neurodesk/webapps' }],
      DwicorrectSettings: {
        PredictionModel: settings.model === 'shore' ? '3dSHORE' : 'Gaussian process',
        EddyCurrentModel: settings.eddyCurrents,
        OutlierReplacement: settings.replaceOutliers ? settings.outliers : 'none',
        SliceToVolume: settings.sliceToVolume,
        Iterations: settings.iterations,
        SusceptibilityField: fieldMode,
        BrainMask: maskSource,
        PhaseEncodingPolarityAssumed: peAssumed,
        TotalReadoutTimeAssumed: readoutAssumed,
        Threads: threads,
        Seconds: seconds,
        CommandLine: `shoreline ${args.join(' ')}`,
        ...(allWarnings.length ? { Warnings: allWarnings } : {}),
      },
    };

    const artifacts = [];
    const save = async (role, filename, data, mediaType) => {
      const dest = join(outDir, filename);
      await writeFile(dest, data);
      artifacts.push({ role, path: dest, mediaType });
    };

    await save('dwi', names.dwi, correctedBytes, 'application/gzip');
    await save('mean-b0', names.meanB0, correctedMeanB0Gz, 'application/gzip');
    await save('mask', names.mask, gzipSync(new Uint8Array(maskNifti)), 'application/gzip');
    if (fieldBytesGz) {
      await save('field', names.field, fieldBytesGz, 'application/gzip');
      await save('fieldSidecar', names.fieldSidecar, `${JSON.stringify(fieldSidecarObj, null, 2)}\n`, 'application/json');
    }
    await save('bval', names.bval, outBvals, 'text/plain');
    await save('bvec', names.bvec, outBvecs, 'text/plain');
    await save('sidecar', names.sidecar, `${JSON.stringify(outSidecar, null, 2)}\n`, 'application/json');
    await save('confounds', names.confounds, confoundsTsv({ parameters: parametersText, movementRms: rmsText, outlierMap: outlierMapText }), 'text/tab-separated-values');
    if (outlierMapText) {
      await save('outliers', names.outliers, outliersTsv(outlierMapText, dwiFrames.dims[2]), 'text/tab-separated-values');
    }
    await save('log', names.log, logText, 'text/plain');

    const rmsRows = table(rmsText);
    const maxRmsMm = rmsRows.reduce((m, row) => Math.max(m, Number.isFinite(row[0]) ? row[0] : 0), 0);
    const reportObj = {
      schemaVersion: 1,
      app: 'dwicorrect',
      operation: 'correct',
      parameters: outSidecar.DwicorrectSettings,
      summary: {
        volumes: dwiFrames.frames,
        b0_volumes: series.b0,
        dwi_volumes: series.dwi,
        mask_voxels: maskVoxels,
        field_mode: fieldMode,
        max_rms_mm: Number(maxRmsMm.toFixed(4)),
        elapsed_s: seconds,
      },
      ...(allWarnings.length ? { warnings: allWarnings } : {}),
      artifacts,
    };

    if (reportPath) {
      const resolvedReport = resolve(reportPath);
      await mkdir(dirname(resolvedReport), { recursive: true });
      await writeFile(resolvedReport, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
    }

    return reportObj;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
