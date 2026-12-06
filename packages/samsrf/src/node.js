// File helpers for Node. Importing this module loads the WebAssembly synchronously.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isNiftiFile, isSubjectHrfFile, resolveHemisphere } from './inputs.js';
import {
  RunAccumulator,
  initSync,
  isGzipped,
  preprocessNiftiRuns,
  readAnatomy,
  readApertures,
  readBensonTemplate,
  readFreeSurferCurv,
  readFreeSurferLabel,
  readFreeSurferSurface,
  readGiftiRun,
  readNiftiMask,
  readOldSchoolHrf,
  subjectHrfKernel,
} from './index.js';

initSync({ module: readFileSync(new URL('../wasm/samsrf_wasm_bg.wasm', import.meta.url)) });

export * from './index.js';

function fromFile(path, read) {
  const bytes = readFileSync(path);
  try {
    return read(bytes);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

export function readRunFile(path) {
  return fromFile(path, readGiftiRun);
}

const APERTURE_FORMATS = [
  ['.nii.gz', 'nii'],
  ['.nii', 'nii'],
  ['.mat', 'mat'],
  ['.gif', 'gif'],
];

export function readAperturesFile(path) {
  const lower = path.toLowerCase();
  const match = APERTURE_FORMATS.find(([extension]) => lower.endsWith(extension));
  if (!match) {
    throw new Error(`${path}: apertures must be a .mat, .nii, .nii.gz or .gif file`);
  }
  return fromFile(path, (bytes) => readApertures(bytes, match[1]));
}

function readUncompressedFile(path) {
  const bytes = readFileSync(path);
  try {
    return isGzipped(bytes) ? new Uint8Array(gunzipSync(bytes)) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

export function readNiftiMaskFile(path) {
  const bytes = readUncompressedFile(path);
  try {
    return readNiftiMask(bytes);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

export function readLabelFile(path) {
  return fromFile(path, readFreeSurferLabel);
}

/** The four fP values of a subject's old-school HRF fit, a file named hrf_*.mat as SamSrf names it. */
export function readSubjectHrfFile(path) {
  if (!isSubjectHrfFile(path)) throw new Error(`${path}: SamSrf reads a subject HRF fit from a file named hrf_*.mat.`);
  if (!existsSync(path)) throw new Error(`${path}: no such subject HRF fit file.`);
  return fromFile(path, readOldSchoolHrf);
}

export function readAnatomyFolder(dir, hemisphere) {
  if (hemisphere !== 'lh' && hemisphere !== 'rh') {
    throw new Error(`hemisphere must be 'lh' or 'rh', not ${JSON.stringify(hemisphere)}`);
  }
  const read = (name) => readFileSync(join(dir, `${hemisphere}.${name}`));
  const thickness = join(dir, `${hemisphere}.thickness`);
  return readAnatomy({
    white: read('white'),
    pial: read('pial'),
    inflated: read('inflated'),
    sphere: read('sphere'),
    curv: read('curv'),
    area: read('area'),
    thickness: existsSync(thickness) ? readFileSync(thickness) : null,
  });
}

export function preprocessRuns(paths, { keep = null, ...options } = {}) {
  if (paths.length === 0) {
    throw new Error('preprocessRuns needs at least one run');
  }
  let accumulator;
  try {
    for (const path of paths) {
      const run = readRunFile(path);
      try {
        accumulator ??= new RunAccumulator(run.vertices, keep, options);
        accumulator.pushRun(run);
      } finally {
        run.free();
      }
    }
    return accumulator.finish();
  } finally {
    accumulator?.free();
  }
}

/**
 * Reads an analysis's files into the parts of a `createJob` spec, as the web app does: the runs are
 * preprocessed keeping the ROI and seed vertices (every vertex without an ROI), with the noise ceiling
 * and global signal (in `precision`, the model's Data_Precision). Every path but `runs` is optional;
 * `hemisphere` flips a template's x0 for 'rh'; `subjectHrf` is the hrf_*.mat fit a model's Hrf names.
 */
export function readAnalysisInputs({
  runs,
  roi = null,
  seed = null,
  apertures = null,
  template = null,
  white = null,
  area = null,
  subjectHrf = null,
  hemisphere,
  normalise = 'zscore',
  combine = 'average',
  precision = 'double',
  arithmeticReference = 'current',
}) {
  if (!runs?.length) throw new Error('readAnalysisInputs needs at least one run.');
  const niftiRuns = runs.filter(isNiftiFile);
  if (niftiRuns.length > 0 && niftiRuns.length < runs.length) {
    throw new Error('Cannot mix volumetric NIfTI runs with surface GIfTI runs in one analysis.');
  }
  const volumetric = niftiRuns.length > 0;
  if (volumetric) {
    if (seed !== null || template !== null || white !== null || area !== null) {
      throw new Error('Volumetric NIfTI runs support pRF and reverse correlation only; connective fields and surface geometry require GIfTI runs.');
    }
    if (roi !== null && !isNiftiFile(roi)) {
      throw new Error(`${roi}: volumetric NIfTI runs require a 3D NIfTI ROI mask (.nii or .nii.gz), not a FreeSurfer label.`);
    }
    const side = resolveHemisphere([], { hemisphere: hemisphere ?? 'vol', required: false });
    if (side !== 'vol') {
      throw new Error(`Volumetric NIfTI runs use hemisphere "vol", not ${JSON.stringify(side)}.`);
    }
    const subjectHrfFit = subjectHrf === null ? null : readSubjectHrfFile(subjectHrf);
    const mask = roi === null ? null : readNiftiMaskFile(roi);
    const data = preprocessNiftiRuns(
      runs.map((path) => () => readUncompressedFile(path)),
      { mask, normalise, combine, noiseCeiling: true, arithmeticReference },
    );
    let serialised = null;
    if (apertures !== null) {
      const read = readAperturesFile(apertures);
      serialised = read.serialize();
      read.free();
    }
    return {
      space: 'volume',
      volume: data.volume,
      roi: mask?.indices ?? null,
      seed: null,
      kept: data.kept,
      data: { volumes: data.volumes, vertices: data.kept, courses: data.data, arithmeticReference: data.arithmeticReference },
      noiseCeiling: data.noiseCeiling,
      globalSignal: null,
      apertures: serialised,
      template: null,
      area: null,
      surface: null,
      subjectHrf: subjectHrfFit,
      totalVertices: data.totalVertices,
    };
  }
  if (roi !== null && isNiftiFile(roi)) {
    throw new Error(`${roi}: surface GIfTI runs require a FreeSurfer .label ROI, not a NIfTI mask.`);
  }
  const side = resolveHemisphere([...runs, roi, seed, template, white, area], { hemisphere, required: template !== null });
  const subjectHrfFit = subjectHrf === null ? null : readSubjectHrfFile(subjectHrf);
  const roiVertices = roi === null ? null : readLabelFile(roi).vertices;
  const seedVertices = seed === null ? null : readLabelFile(seed).vertices;
  const keep = roiVertices === null ? null : Uint32Array.from(new Set([...roiVertices, ...(seedVertices ?? [])])).sort();
  const data = preprocessRuns(runs, { keep, normalise, combine, noiseCeiling: true, globalSignal: true, precision, arithmeticReference });
  const kept = data.kept ?? Uint32Array.from({ length: data.totalVertices }, (_, index) => index);
  let serialised = null;
  if (apertures !== null) {
    const read = readAperturesFile(apertures);
    serialised = read.serialize();
    read.free();
  }
  const surface = white === null ? null : fromFile(white, readFreeSurferSurface);
  return {
    space: 'surface',
    volume: null,
    roi: roiVertices,
    seed: seedVertices,
    kept,
    data: { volumes: data.volumes, vertices: kept, courses: data.data, arithmeticReference: data.arithmeticReference },
    noiseCeiling: data.noiseCeiling,
    globalSignal: data.globalSignal,
    apertures: serialised,
    template: template === null ? null : fromFile(template, (bytes) => readBensonTemplate(bytes, side)),
    area: area === null ? null : fromFile(area, readFreeSurferCurv),
    surface: surface && { vertices: surface.vertices, faces: surface.faces },
    subjectHrf: subjectHrfFit,
    totalVertices: data.totalVertices,
  };
}

/**
 * The `createJob` spec for `kind` on `readAnalysisInputs` output; `roi` overrides the ROI label. A subject
 * HRF fit becomes the kernel `hrf.oldSchool(TR, fP)`, as the web app builds it.
 */
export function analysisSpec(inputs, kind, model, { roi = inputs.roi } = {}) {
  const text = typeof model === 'string' ? model : JSON.stringify(model);
  return {
    kind,
    model: text,
    apertures: inputs.apertures ?? undefined,
    hrf: inputs.subjectHrf ? subjectHrfKernel(JSON.parse(text), inputs.subjectHrf) : undefined,
    data: inputs.data,
    roi,
    noiseCeiling: inputs.noiseCeiling,
    globalSignal: inputs.globalSignal,
    seed: inputs.seed && inputs.template ? { vertices: inputs.seed, template: inputs.template } : null,
    surface: inputs.surface,
    area: inputs.area,
    totalVertices: inputs.totalVertices,
  };
}

/** The `[start, end)` ranges that split `total` positions into `shards` pieces. */
export function shardRanges(total, shards = 1) {
  return Array.from({ length: shards }, (_, index) => [Math.floor((index * total) / shards), Math.floor(((index + 1) * total) / shards)]);
}

/** Runs a job over `[0, vertexCount)` in `shards` pieces in this thread and merges, as the app does. */
export function runJob(job, shards = 1, onProgress) {
  const total = job.vertexCount;
  const partials = shardRanges(total, shards).map(([start, end]) => job.run(start, end, onProgress ? (done) => onProgress(start + done, total) : undefined));
  return job.merge(partials.reverse());
}
