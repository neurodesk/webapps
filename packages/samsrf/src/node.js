// File helpers for Node. Importing this module loads the WebAssembly synchronously.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { isNiftiFile, isSubjectHrfFile, resolveHemisphere } from './inputs.js';
import {
  RunAccumulator,
  extractVertexHrfMaps,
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
  readMapSet,
  readNiftiMask,
  readOldSchoolHrf,
  readSingleScalarMap,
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

function decompressNiftiNode(bytes) {
  return isGzipped(bytes) ? new Uint8Array(gunzipSync(bytes)) : bytes;
}

/**
 * Minimal synchronous ZIP reader using `node:zlib.inflateRawSync` (stored method 0 and deflate
 * method 8), keeping `@neurodesk/samsrf` free of runtime npm dependencies.
 */
export function unzipSyncNode(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === buf.length) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error('missing ZIP end-of-central-directory record');
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported');
  }
  if (cdOffset + cdSize > eocd) {
    throw new Error('truncated ZIP central directory');
  }
  const decoder = new TextDecoder('utf-8');
  const files = {};
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buf.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('corrupt ZIP central directory entry');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(buf.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if ((flags & 1) !== 0) throw new Error(`encrypted ZIP entry ${name} is not supported`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`ZIP64 entry ${name} is not supported`);
    }
    if (Object.hasOwn(files, name)) throw new Error(`duplicate ZIP entry ${name}`);
    if (localOffset + 30 > buf.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`corrupt ZIP local header for ${name}`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`truncated ZIP entry ${name}`);
    const payload = buf.subarray(dataStart, dataEnd);
    if (method === 0) {
      if (payload.length !== uncompressedSize) throw new Error(`ZIP entry ${name} size mismatch`);
      files[name] = new Uint8Array(payload);
    } else if (method === 8) {
      const inflated = inflateRawSync(payload, { maxOutputLength: Math.max(1, uncompressedSize) });
      if (inflated.length !== uncompressedSize) throw new Error(`ZIP entry ${name} uncompressed size mismatch`);
      files[name] = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } else {
      throw new Error(`unsupported ZIP compression method ${method} for ${name}`);
    }
  }
  return files;
}

/** Reads a SamSrf map set (`.zip`, `_lossless.bin`, `.gii`, or `.nii`/`.nii.gz`) from file paths. */
export async function readMapSetFiles(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  const entries = list.map((path) => {
    const raw = readFileSync(path);
    return { name: path, bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) };
  });
  return readMapSet(entries, { decompressNifti: decompressNiftiNode, unzip: unzipSyncNode });
}

/** Reads a single scalar map file (or paired bilateral LH+RH GIfTIs) from file path(s). */
export async function readSingleScalarMapFiles(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  const entries = list.map((path) => {
    const raw = readFileSync(path);
    return { name: path, bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) };
  });
  return readSingleScalarMap(entries, { decompressNifti: decompressNiftiNode, unzip: unzipSyncNode });
}

/** Reads and validates the 5 canonical vertex-wise HRF maps from file path(s). */
export async function readVertexHrfFiles(paths) {
  return extractVertexHrfMaps(await readMapSetFiles(paths));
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
 * HRF fit becomes the kernel `hrf.oldSchool(TR, fP)`, as the web app builds it; optional `seedFineFit`
 * and `vertexHrf` map tables are passed through directly.
 */
export function analysisSpec(inputs, kind, model, { roi = inputs.roi, seedFineFit = inputs.seedFineFit ?? null, vertexHrf = inputs.vertexHrf ?? null } = {}) {
  const text = typeof model === 'string' ? model : JSON.stringify(model);
  return {
    kind,
    model: text,
    apertures: inputs.apertures ?? undefined,
    hrf: !vertexHrf && inputs.subjectHrf ? subjectHrfKernel(JSON.parse(text), inputs.subjectHrf) : undefined,
    vertexHrf: vertexHrf ?? undefined,
    data: inputs.data,
    roi,
    noiseCeiling: inputs.noiseCeiling,
    globalSignal: inputs.globalSignal,
    seed: inputs.seed && inputs.template ? { vertices: inputs.seed, template: inputs.template } : null,
    surface: inputs.surface,
    area: inputs.area,
    seedFineFit: seedFineFit ?? undefined,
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
