// SamSrf's readers, models, HRFs, pRF functions and preprocessing on one WebAssembly
// module, for browsers and Node. README.md documents every export.
import wasmInit, * as core from '../wasm/samsrf_wasm.js';
import { isSubjectHrf, isVertexHrf } from './inputs.js';

export { Apertures, Run } from '../wasm/samsrf_wasm.js';
export { isFitHrf, isSubjectHrf, isVertexHrf } from './inputs.js';
export { LOSSLESS_FORMAT, LOSSLESS_VERSION, LOSSLESS_VERTEX_HRF_VERSION, losslessName, readLossless, writeLossless } from './lossless.js';
export {
  DEFAULT_HRF_SEEDS,
  VERTEX_HRF_PARAMS,
  autoSeedMapping,
  buildSeedMatrix,
  extractVertexHrfMaps,
  fineParamNames,
  parseSeedMapSpec,
  readMapSet,
  readSingleScalarMap,
  validateMapSetGeometry,
} from './mapsets.js';
export {
  PROVENANCE_FORMAT,
  PROVENANCE_VERSION,
  SAMSRF_SOURCE,
  buildAnalysisProvenance,
  buildMapFiles,
  giiMapFileName,
  inputRecord,
  mapFileName,
  modelFileName,
  niiMapFileName,
  provenanceFileName,
  serializeModelJson,
} from './provenance.js';
export {
  createNiftiRunAccumulator,
  decompressNifti,
  exportNiis,
  headerFromDescriptor,
  indexToVoxel,
  invertAffine,
  isGzipped,
  isNiftiName,
  isNiftiTimeSeries,
  isNiftiVolume3D,
  mmToVoxel,
  parseNiftiHeader,
  preprocessNiftiRuns,
  readNiftiHeaderFromFile,
  readNiftiMask,
  readNiftiRun,
  readNiftiScalar,
  sameNiftiGrid,
  spatialUnitToMm,
  validateVolumeDescriptor,
  volumeDescriptor,
  voxelToIndex,
  voxelToMm,
  writeFloat32Nifti,
} from './nifti.js';
export { createInspector, formatTimecourseCsv } from './inspect.js';
export {
  BILATERAL_X_SHIFTS,
  combineLabels,
  combineMeshes,
  combinePreprocessed,
  combineScalars,
  hemisphereStem,
  nvertLhFromFaces,
  pairHemisphereRuns,
  splitMaps,
} from './bilateral.js';

export function init(input) {
  return wasmInit(input === undefined ? undefined : { module_or_path: input });
}

export function initSync({ module }) {
  return core.initSync({ module });
}

export function version() {
  return core.version();
}

export function readGifti(bytes) {
  return core.readGifti(bytes);
}

export function readGiftiRun(bytes) {
  return core.readGiftiRun(bytes);
}

export function readGiftiSurface(bytes) {
  return core.readGiftiSurface(bytes);
}

export function readFreeSurferSurface(bytes) {
  return core.readFreeSurferSurface(bytes);
}

export function readFreeSurferCurv(bytes) {
  return core.readFreeSurferCurv(bytes);
}

export function readFreeSurferLabel(bytes) {
  return core.readFreeSurferLabel(bytes);
}

export function readAnatomy({ white, pial, inflated, sphere, curv, area, thickness }) {
  return core.readAnatomy(white, pial, inflated, sphere, curv, area, thickness ?? undefined);
}

export function readMat(bytes) {
  return core.readMat(bytes);
}

export function readOldSchoolHrf(bytes) {
  return core.readOldSchoolHrf(bytes);
}

export function readApertures(bytes, format) {
  return core.readApertures(bytes, format);
}

export function parseModel(kind, json) {
  return JSON.parse(core.parseModel(kind, json));
}

function matrix(arg, index) {
  if (typeof arg === 'number') {
    return { rows: 1, cols: 1, data: [arg] };
  }
  if (Array.isArray(arg) || ArrayBuffer.isView(arg)) {
    return { rows: arg.length, cols: 1, data: arg };
  }
  const { rows, cols, data } = arg ?? {};
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || data?.length !== rows * cols) {
    throw new Error(`expression argument ${index + 1} must be a number, an array or { rows, cols, data } with rows * cols values`);
  }
  return arg;
}

export function evaluateExpression(source, args) {
  const matrices = args.map(matrix);
  const data = new Float64Array(matrices.reduce((total, { data }) => total + data.length, 0));
  let offset = 0;
  for (const { data: values } of matrices) {
    data.set(values, offset);
    offset += values.length;
  }
  const rows = Uint32Array.from(matrices, ({ rows }) => rows);
  const cols = Uint32Array.from(matrices, ({ cols }) => cols);
  return core.evaluateExpression(source, rows, cols, data);
}

export function prfProfile(source, params, xy) {
  const values = Float64Array.from(params);
  if (typeof xy === 'number') {
    return core.prfProfileGrid(source, values, xy);
  }
  return core.prfProfileXy(source, values, xy);
}

export function predictTimecourse(rfp, apertures) {
  return core.predictTimecourse(rfp, apertures);
}

export function predictResponse(source, params, xy, apertures, divisiveNormalisation = false) {
  return core.predictResponse(source, Float64Array.from(params), xy, apertures, Boolean(divisiveNormalisation)) ?? null;
}

export function pearson(x, y) {
  return core.pearson(Float64Array.from(x), Float64Array.from(y));
}

export function errfun({ prfFunction, apertures, xy, hrf, params, observed, downsampling = 1, cssNonlinearity = false, divisiveNormalisation = false }) {
  const source = typeof prfFunction === 'string' ? prfFunction : prfFunction?.source;
  const fit = hrf != null && !ArrayBuffer.isView(hrf) && !Array.isArray(hrf);
  const kernel = fit ? undefined : Float64Array.from(hrf);
  return core.errfun(source, apertures, xy, kernel, fit ? hrf.fit : undefined, Float64Array.from(params), observed, downsampling, cssNonlinearity, Boolean(divisiveNormalisation));
}

export const hrf = {
  doublegamma(tr, p = []) {
    return core.hrfDoublegamma(tr, Float64Array.from(p));
  },
  spmCanonical(tr) {
    return core.hrfSpmCanonical(tr);
  },
  deHaas(tr) {
    return core.hrfDeHaas(tr);
  },
  oldSchool(tr, fp) {
    return core.hrfOldSchool(tr, Float64Array.from(fp));
  },
  convolve(y, kernel, downsampling = 1) {
    return core.hrfConvolve(y, kernel, downsampling);
  },
  resolve(spec, tr) {
    const values = spec.values === undefined ? undefined : Float64Array.from(spec.values);
    return core.hrfResolve(spec.type, values, spec.file, tr);
  },
};

/**
 * The kernel of the subject HRF fit a model's Hrf names (hrf_*): `hrf.oldSchool(model.TR, fP)` with fP
 * from `readOldSchoolHrf`. createJob takes it as `spec.hrf`; the engine leaves file-backed HRFs to its caller.
 */
export function subjectHrfKernel(model, fP) {
  if (!isSubjectHrf(model.Hrf)) throw new Error(`model: Hrf ${JSON.stringify(model.Hrf ?? null)} does not name a subject HRF fit (hrf_*)`);
  // The engine reads a one-element array as its value, as MATLAB's jsondecode gives it.
  const tr = Array.isArray(model.TR) && model.TR.length === 1 ? model.TR[0] : model.TR;
  if (!(typeof tr === 'number' && Number.isFinite(tr) && tr > 0)) throw new Error(`model: TR must be a positive number to build the subject HRF, not ${JSON.stringify(model.TR ?? null)}`);
  const values = Array.from(fP);
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) throw new Error('subject HRF fit: fP holds a value that is not finite');
  const kernel = hrf.oldSchool(tr, Float64Array.from(values));
  if (!kernel.length || !kernel.every(Number.isFinite)) throw new Error('subject HRF fit: fP gives an empty or non-finite kernel');
  return kernel;
}

const PREPROCESS_DEFAULTS = { normalise: 'zscore', combine: 'average', noiseCeiling: true, globalSignal: false, precision: 'double', arithmeticReference: 'current' };

export class RunAccumulator {
  #inner;

  constructor(totalVertices, keep = null, options = {}) {
    const { normalise, combine, noiseCeiling, globalSignal, precision, arithmeticReference: reference } = { ...PREPROCESS_DEFAULTS, ...options };
    this.#inner = new core.RunAccumulator(totalVertices, keep ?? undefined, normalise, combine, noiseCeiling, globalSignal, precision, arithmeticReference(reference));
  }

  pushRun(run) {
    this.#inner.pushRun(run);
  }

  finish() {
    return this.#inner.finish();
  }

  free() {
    this.#inner.free();
  }
}

export function detrend(x) {
  return core.detrend(Float64Array.from(x));
}

export function zscore(x) {
  return core.zscore(Float64Array.from(x));
}

export function noiseCeiling(odd, even) {
  return core.noiseCeiling(odd, even);
}

export function removeNoise({ volumes, vertices, data }, covariates, nCovariates) {
  return core.removeNoise(volumes, vertices, data, covariates, nCovariates);
}

export const ARITHMETIC_REFERENCES = Object.freeze({
  current: 'Current (default)',
  'matlab-amd': 'MATLAB AMD reference',
  'matlab-intel': 'MATLAB Intel reference',
});

export function arithmeticReference(value = 'current') {
  if (typeof value !== 'string' || !Object.hasOwn(ARITHMETIC_REFERENCES, value)) throw new Error(`Unknown arithmetic reference ${JSON.stringify(value)}.`);
  return value;
}

export const EXPORT_CONVENTIONS = Object.freeze({
  'samsrf-10.4': 'Geometric eccentricity (SamSrf 10.4)',
  'samsrfx-10.003': 'Legacy SamSrfX 10.003 (radius − 0.5)',
});

export function exportConvention(value = 'samsrf-10.4') {
  if (typeof value !== 'string' || !Object.hasOwn(EXPORT_CONVENTIONS, value)) throw new Error(`Unknown export convention ${JSON.stringify(value)}.`);
  return value;
}

export function exportGiis({ values, vertices, data }, prefix, selection = null, convention) {
  return core.exportGiis(values, vertices, data, prefix, selection ?? undefined, exportConvention(convention));
}

export function writeGiftiMap(values) {
  return core.writeGiftiMap(values);
}

export function polarAndEccentricity({ values, vertices, data }, convention) {
  return core.polarAndEccentricity(values, vertices, data, exportConvention(convention));
}

const ANALYSES = ['prf', 'rc', 'cf'];

function check(condition, message) {
  if (!condition) {
    throw new Error(`createJob: ${message}`);
  }
}

function isUint32(value) {
  return value instanceof Uint32Array;
}

function isFloat64(value) {
  return value instanceof Float64Array;
}

function checkMaps(name, maps, totalVertices) {
  check(Array.isArray(maps?.values) && maps.values.every((value) => typeof value === 'string'), `${name}.values must be an array of row names`);
  check(isFloat64(maps.data) && maps.data.length === maps.values.length * totalVertices, `${name}.data must hold values.length x totalVertices values`);
}

function validateJobSpec(spec) {
  const { kind, model, apertures, hrf: hrfInput, vertexHrf, data, roi, noiseCeiling: ceiling, globalSignal, seed, surface, area, seedFineFit, totalVertices } = spec ?? {};
  check(ANALYSES.includes(kind), `kind must be one of ${ANALYSES.join(', ')}`);
  check(typeof model === 'string', 'model must be the model JSON text');
  const hrfFitOverride = hrfInput === 'fit'
    ? true
    : (hrfInput !== undefined || (vertexHrf !== undefined && vertexHrf !== null))
      ? false
      : undefined;
  core.parseModel(kind, model, hrfFitOverride);
  check(arithmeticReference(data?.arithmeticReference) === arithmeticReference(JSON.parse(model).Arithmetic_Reference), 'preprocessing and model must use the same arithmetic reference');
  check(Number.isInteger(totalVertices) && totalVertices > 0, 'totalVertices must be a positive integer');
  if (apertures !== undefined) {
    check(apertures instanceof Uint8Array, 'apertures must be the bytes of Apertures.serialize()');
  }
  if (hrfInput !== undefined) {
    check(isFloat64(hrfInput) || hrfInput === 'fit' || hrfInput === 'none', "hrf must be a Float64Array kernel, 'fit' or 'none'");
  }
  if (vertexHrf !== undefined && vertexHrf !== null) {
    check(kind !== 'cf', 'vertexHrf applies to prf and rc, not cf');
    check(hrfInput === undefined, 'cannot pass both hrf and vertexHrf');
    checkMaps('vertexHrf', vertexHrf, totalVertices);
  }
  const { volumes, vertices, courses } = data ?? {};
  check(Number.isInteger(volumes) && volumes > 0, 'data.volumes must be a positive integer');
  check(isUint32(vertices), 'data.vertices must be a Uint32Array');
  check(isFloat64(courses) && courses.length === volumes * vertices.length, 'data.courses must be a Float64Array of volumes x vertices values');
  check(vertices.every((vertex) => vertex < totalVertices), 'data.vertices must be below totalVertices');
  if (roi !== undefined && roi !== null) {
    check(isUint32(roi), 'roi must be a Uint32Array');
  }
  if (ceiling !== undefined && ceiling !== null) {
    check(isFloat64(ceiling) && ceiling.length === vertices.length, 'noiseCeiling must be a Float64Array with one value per vertex');
  }
  if (globalSignal !== undefined && globalSignal !== null) {
    check(isFloat64(globalSignal) && globalSignal.length === volumes, 'globalSignal must be a Float64Array with one value per volume');
  }
  if (seed !== undefined && seed !== null) {
    check(isUint32(seed.vertices), 'seed.vertices must be a Uint32Array');
    checkMaps('seed.template', seed.template, totalVertices);
  }
  if (surface !== undefined && surface !== null) {
    check(isFloat64(surface.vertices) && surface.vertices.length === 3 * totalVertices, 'surface.vertices must be a Float64Array of 3 x totalVertices values');
    check(isUint32(surface.faces) && surface.faces.length % 3 === 0, 'surface.faces must be a Uint32Array of vertex triples');
  }
  if (area !== undefined && area !== null) {
    check(isFloat64(area) && area.length === totalVertices, 'area must be a Float64Array with one value per vertex');
  }
  if (seedFineFit !== undefined && seedFineFit !== null) {
    checkMaps('seedFineFit', seedFineFit, totalVertices);
  }
}

/** A prepared analysis; `run` and `merge` are on the handle, `free` releases it. */
export class Job {
  #inner;

  constructor(inner) {
    this.#inner = inner;
  }

  get arithmeticReference() {
    return this.#inner.arithmeticReference;
  }

  get fineFit() {
    return this.#inner.fineFit ?? null;
  }

  get vertexCount() {
    return this.#inner.vertexCount;
  }

  get analysed() {
    return this.#inner.analysed();
  }

  get values() {
    return this.#inner.values();
  }

  get outSuffix() {
    return this.#inner.outSuffix;
  }

  get modelName() {
    return this.#inner.modelName;
  }

  run(start, end, onProgress) {
    return this.#inner.run(start, end, onProgress ?? undefined);
  }

  merge(partials) {
    if (!Array.isArray(partials) || !partials.every((partial) => partial instanceof Uint8Array)) {
      throw new Error('merge: partials must be an array of the Uint8Arrays Job.run returns');
    }
    return this.#inner.merge(partials);
  }

  free() {
    this.#inner.free();
  }
}

export function createJob(spec, onProgress) {
  validateJobSpec(spec);
  const { kind, model, apertures, hrf: hrfInput, vertexHrf, data, roi, noiseCeiling: ceiling, globalSignal, seed, surface, area, seedFineFit, totalVertices } = spec;
  let hrfMode = 'model';
  let hrfKernel;
  let vertexHrfValues;
  let vertexHrfData;
  if (vertexHrf !== undefined && vertexHrf !== null) {
    hrfMode = 'vertexMaps';
    vertexHrfValues = vertexHrf.values;
    vertexHrfData = vertexHrf.data;
  } else if (hrfInput === 'fit' || hrfInput === 'none') {
    hrfMode = hrfInput;
  } else if (hrfInput !== undefined) {
    hrfMode = 'kernel';
    hrfKernel = hrfInput;
  }
  const inner = core.createJob(
    kind,
    model,
    apertures ?? undefined,
    hrfMode,
    hrfKernel,
    data.volumes,
    data.vertices,
    data.courses,
    roi ?? undefined,
    ceiling ?? undefined,
    globalSignal ?? undefined,
    seed?.vertices ?? undefined,
    seed?.template.values ?? undefined,
    seed?.template.data ?? undefined,
    surface?.vertices ?? undefined,
    surface?.faces ?? undefined,
    area ?? undefined,
    seedFineFit?.values ?? undefined,
    seedFineFit?.data ?? undefined,
    totalVertices,
    onProgress ?? undefined,
    arithmeticReference(data.arithmeticReference),
    vertexHrfValues,
    vertexHrfData,
  );
  return new Job(inner);
}

export function mergePartials(job, partials) {
  return job.merge(partials);
}

export function readBensonTemplate(bytes, hemisphere = 'lh') {
  return core.readBensonTemplate(bytes, hemisphere === 'rh');
}
