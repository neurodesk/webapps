// The one module that talks to the SamSrf engine (@neurodesk/samsrf). Everything
// else in the app reaches the engine through these exports: the worker pool
// (pool.js, worker.js) runs analyses with createJob, runShard and mergeShards, and
// the viewer reads its surface with readSurfaceMesh, so it draws the mesh the
// analysis reads.
//
// An analysis is shardable by unit (a vertex of the ROI, or of the whole surface
// without one): createJob reads the inputs once, runShard fits units
// [start, end) and can run in any worker, and mergeShards turns the shards into
// SamSrf's map set, the GIfTI files samsrf_export_giis writes and the lossless file
// (every Srf.Data value in float64, with any imaginary parts).
//
// Each worker holds one WebAssembly instance. createJob builds the `createJob`
// spec of @neurodesk/samsrf and prepares the analysis once to validate it and
// count its vertices; every worker prepares its own copy from that spec (for
// prf this generates the search space) the first time it runs a shard.

import { unzipSync } from "fflate";
import {
  arithmeticReference,
  autoSeedMapping,
  buildMapFiles,
  buildSeedMatrix,
  combineLabels,
  combineMeshes,
  combinePreprocessed,
  combineScalars,
  createInspector as createSamsrfInspector,
  createJob as createSamsrfJob,
  createNiftiRunAccumulator,
  decompressNifti,
  exportGiis,
  exportNiis,
  exportConvention,
  extractVertexHrfMaps,
  fineParamNames,
  formatTimecourseCsv,
  indexToVoxel,
  init,
  inputRecord,
  invertAffine,
  isNiftiName,
  isNiftiTimeSeries,
  isNiftiVolume3D,
  losslessName,
  mmToVoxel,
  nvertLhFromFaces,
  pairHemisphereRuns,
  parseNiftiHeader,
  parseSeedMapSpec,
  polarAndEccentricity,
  readApertures,
  readBensonTemplate,
  readFreeSurferCurv,
  readFreeSurferLabel,
  readFreeSurferSurface,
  readGifti as readSamsrfGifti,
  readGiftiRun,
  readGiftiSurface,
  readLossless as readSamsrfLossless,
  readMapSet as readSamsrfMapSet,
  readNiftiHeaderFromFile,
  readNiftiMask,
  readNiftiScalar,
  readOldSchoolHrf,
  readSingleScalarMap as readSamsrfSingleScalarMap,
  RunAccumulator,
  sameNiftiGrid,
  splitMaps,
  subjectHrfKernel,
  validateMapSetGeometry,
  validateVolumeDescriptor,
  version as coreVersion,
  VERTEX_HRF_PARAMS,
  volumeDescriptor,
  voxelToIndex,
  voxelToMm,
  writeFloat32Nifti,
  writeLossless,
} from "@neurodesk/samsrf";
import { hemisphereOf, isSubjectHrf, resolveHemisphere } from "@neurodesk/samsrf/inputs";

export {
  autoSeedMapping,
  buildSeedMatrix,
  combineMeshes,
  combineScalars,
  decompressNifti,
  exportConvention,
  extractVertexHrfMaps,
  fineParamNames,
  formatTimecourseCsv,
  indexToVoxel,
  invertAffine,
  isNiftiName,
  isNiftiTimeSeries,
  isNiftiVolume3D,
  mmToVoxel,
  nvertLhFromFaces,
  parseNiftiHeader,
  parseSeedMapSpec,
  polarAndEccentricity,
  readNiftiHeaderFromFile,
  readNiftiScalar,
  sameNiftiGrid,
  splitMaps,
  validateMapSetGeometry,
  validateVolumeDescriptor,
  VERTEX_HRF_PARAMS,
  volumeDescriptor,
  voxelToIndex,
  voxelToMm,
  writeFloat32Nifti,
};

export async function readGifti(bytes) {
  await init();
  return readSamsrfGifti(bytes);
}

export async function readLossless(bytes) {
  await init();
  return readSamsrfLossless(bytes);
}

export async function readMapSet(entries) {
  await init();
  return readSamsrfMapSet(entries, { unzip: unzipSync });
}

export async function readSingleScalarMap(entriesOrEntry) {
  await init();
  return readSamsrfSingleScalarMap(entriesOrEntry, { unzip: unzipSync });
}

export async function createInspector(spec, merged, meta) {
  await init();
  return createSamsrfInspector(spec, merged, meta);
}

export async function exportResultGiis(maps, prefix, convention) {
  await init();
  return exportGiis(maps, prefix, null, convention);
}

export async function exportResultNiis(maps, prefix, volume, convention) {
  await init();
  return exportNiis(maps, prefix, volume, null, convention);
}

/** @typedef {import('./models.js').Analysis} Analysis */
/** @typedef {import('./inputs.js').SurfaceRole} SurfaceRole */

/**
 * A file as the worker receives it.
 * @typedef {{ name: string, bytes: Uint8Array }} NamedBytes
 */

/**
 * @typedef {{
 *   analysis: Analysis,
 *   model: Record<string, unknown>,   // SamSrf model JSON (Models/Json/*.json shape); Hrf may be "Inf"
 *   runs: NamedBytes[],               // GIfTI time series, one per run, in run order
 *   apertures: NamedBytes | null,     // SamSrf .mat, NIfTI or animated GIF (prf and rc)
 *   roi: NamedBytes | null,           // FreeSurfer .label restricting the analysis
 *   surfaces: Partial<Record<'area' | 'white', NamedBytes>>, // cf geometry: area, plus white when Smoothing > 0
 *   template: NamedBytes | null,      // cf: template map GIfTI (polar, eccentricity, ROI arrays)
 *   seed: NamedBytes | null,          // cf: seed region .label
 *   subjectHrf: NamedBytes | null,    // prf and rc: the hrf_*.mat (fP) a model's Hrf names
 *   normalise: boolean,               // detrend and z-score each run (SamSrfAnalysis -norm)
 *   average: boolean,                 // average runs (true) or concatenate them (false) (SamSrfAnalysis -aver)
 * }} JobInputs
 */

/**
 * Structured-cloneable; the pool copies it into every worker.
 * @typedef {{
 *   analysis: Analysis,
 *   units: number,                    // shardable units; runShard takes 0 <= start < end <= units
 *   vertexCount: number,              // vertices of the full surface, the length of every map
 *   outName: string,                  // SamSrf's OutFile, e.g. lh_pRF_Gaussian
 *   hemisphere: string,               // resolved hemisphere (lh, rh, bi or srf)
 *   coreVersion: string,              // @neurodesk/samsrf Rust core version
 *   options: { hemisphere: string, normalise: 'zscore' | 'none', combine: 'average' | 'concatenate' },
 *   inputs: { role: string, name: string, bytes: number }[],
 *   subjectHrf: { file: string, fP: number[] } | null,
 *   precision: "double" | "single",   // the model's Data_Precision
 *   exportConvention: string,         // resolved map export convention
 *   arithmeticReference: string,      // resolved arithmetic reference
 *   summary: string[],                // lines for the analysis log (inputs, model, preprocessing)
 *   spec: object,                     // the @neurodesk/samsrf createJob spec (typed arrays)
 *   prepared: number,                 // Date.now() when the inputs were read, for the fit's timing
 * }} Job
 */

/** Structured-cloneable partial result of runShard (Job.run's bytes); only mergeShards reads it. @typedef {Uint8Array} Shard */

/**
 * @typedef {{
 *   outName: string,
 *   hemisphere: string,
 *   coreVersion: string,
 *   precision: "double" | "single",
 *   exportConvention: string,
 *   arithmeticReference: string,
 *   options: { hemisphere: string, normalise: 'zscore' | 'none', combine: 'average' | 'concatenate' },
 *   inputs: { role: string, name: string, bytes: number }[],
 *   subjectHrf: { file: string, fP: number[] } | null,
 *   vertexCount: number,
 *   analysedVertices: number,
 *   rawMaps: string[],                              // Srf.Values row names before derived Polar/Eccentricity
 *   mapFiles: Record<string, string>,               // map name -> exported GIfTI filename
 *   maps: { name: string, values: Float32Array }[], // Srf.Values rows, then Polar and Eccentricity when x0/y0 exist
 *   files: (NamedBytes & { map?: string })[],       // the GIfTI files samsrf_export_giis writes; map names the maps entry each holds
 *   lossless: NamedBytes,                           // writeLossless of the merged result, <outName>_lossless.bin
 *   summary: string[],                              // lines for the analysis log
 * }} Result
 */

export const ENGINE = Object.freeze({ stub: false, name: "SamSrf (@neurodesk/samsrf)" });

/**
 * Reads and preprocesses the scientific inputs into a `@neurodesk/samsrf` spec without
 * building the coarse search space (used by both `createJob` and saved-result inspection).
 */
export async function prepareSpec(inputs, { requireGeometry = true } = {}) {
  if (!inputs.runs.length) throw new Error("Add at least one run.");
  const convention = exportConvention(inputs.model.Export_Convention);
  const reference = arithmeticReference(inputs.model.Arithmetic_Reference);
  const niftiCount = inputs.runs.filter((file) => isNiftiName(file.name)).length;
  if (niftiCount > 0 && niftiCount < inputs.runs.length) {
    throw new Error("Cannot mix volumetric NIfTI runs with surface GIfTI runs in one analysis.");
  }
  const volumetric = niftiCount > 0;
  const bilateralPair = !volumetric && Boolean(inputs.partnerRuns?.length);
  if (volumetric && inputs.analysis === "cf") {
    throw new Error("Connective fields require cortical surface GIfTI runs, not volumetric NIfTI runs.");
  }
  if (bilateralPair && inputs.analysis === "cf") {
    throw new Error("Connective fields require single-hemisphere cortical surface runs (lh or rh), not bilateral pairs.");
  }
  if (volumetric && inputs.roi && !isNiftiName(inputs.roi.name)) {
    throw new Error(`${inputs.roi.name}: volumetric NIfTI runs require a 3D NIfTI ROI mask (.nii or .nii.gz), not a FreeSurfer label.`);
  }
  if (!volumetric && inputs.roi && isNiftiName(inputs.roi.name)) {
    throw new Error(`${inputs.roi.name}: surface GIfTI runs require a FreeSurfer .label ROI, not a NIfTI mask.`);
  }
  const hemisphere = volumetric
    ? "vol"
    : bilateralPair
      ? "bi"
      : resolveHemisphere([
        ...inputs.runs.map(file => file.name),
        inputs.roi?.name,
        inputs.seed?.name,
        inputs.template?.name,
        ...Object.values(inputs.surfaces ?? {}).map(file => file.name),
      ], { required: inputs.analysis === "cf" });
  await init();
  const started = Date.now();
  const precision = inputs.model.Data_Precision === "single" ? "single" : "double";
  let hrfLine = null;
  let seedLine = null;
  let subjectHrfMeta = null;
  let vertexHrfMeta = null;
  let seedFineFitMeta = null;
  const pairedRuns = bilateralPair ? pairHemisphereRuns(inputs.runs, inputs.partnerRuns) : null;
  const inputRecords = (pairedRuns ? pairedRuns.lh : inputs.runs).map((file) => inputRecord({ role: "run", name: file.name, bytes: file.bytes.byteLength }));
  if (pairedRuns) {
    for (const file of pairedRuns.rh) inputRecords.push(inputRecord({ role: "run", name: file.name, bytes: file.bytes.byteLength }));
  }
  if (inputs.roi) inputRecords.push(inputRecord({ role: "roi", name: inputs.roi.name, bytes: inputs.roi.bytes.byteLength }));
  if (bilateralPair && inputs.partnerRoi) inputRecords.push(inputRecord({ role: "roi", name: inputs.partnerRoi.name, bytes: inputs.partnerRoi.bytes.byteLength }));

  let roi = null;
  let seed = null;
  let data;
  let volume = null;
  let backgroundBytes = null;
  let nvertLh = null;
  if (volumetric) {
    let mask = null;
    if (inputs.roi) {
      const uncompressedMask = await decompressFile(inputs.roi);
      mask = fromFile({ name: inputs.roi.name, bytes: uncompressedMask }, readNiftiMask);
      roi = mask.indices;
    }
    const accumulator = createNiftiRunAccumulator({
      runCount: inputs.runs.length,
      mask,
      normalise: inputs.normalise ? "zscore" : "none",
      combine: inputs.average ? "average" : "concatenate",
      noiseCeiling: true,
      arithmeticReference: reference,
    });
    for (const runFile of inputs.runs) {
      const decoded = await decompressFile(runFile);
      fromFile({ name: runFile.name, bytes: decoded }, (bytes) => accumulator.push(bytes));
    }
    data = accumulator.finish();
    volume = data.volume;
    backgroundBytes = data.mean ? writeFloat32Nifti(data.mean, volume, { viewerSafe: true }) : null;
  } else if (bilateralPair) {
    let lhRoi = null;
    let rhRoi = null;
    let combinedRoi = null;
    if (inputs.roi && inputs.partnerRoi) {
      const sideA = hemisphereOf(inputs.roi.name);
      const sideB = hemisphereOf(inputs.partnerRoi.name);
      if (sideA === "rh" && sideB === "lh") {
        lhRoi = readLabel(inputs.partnerRoi);
        rhRoi = readLabel(inputs.roi);
      } else if (sideA === "lh" && sideB === "rh") {
        lhRoi = readLabel(inputs.roi);
        rhRoi = readLabel(inputs.partnerRoi);
      } else {
        throw new Error(`Bilateral ROI labels must pair lh and rh (got ${inputs.roi.name} and ${inputs.partnerRoi.name}).`);
      }
    } else if (inputs.roi) {
      const side = hemisphereOf(inputs.roi.name);
      if (side === "lh" || side === "rh") {
        throw new Error(`Bilateral analysis requires both lh and rh ROI labels (got ${inputs.roi.name} only), or one unprefixed combined ROI.`);
      }
      combinedRoi = readLabel(inputs.roi);
      if (!combinedRoi.length) throw new Error(`${inputs.roi.name}: ROI label selects 0 vertices.`);
    } else if (inputs.partnerRoi) {
      throw new Error(`Bilateral analysis requires both lh and rh ROI labels (got ${inputs.partnerRoi.name} only), or one unprefixed combined ROI.`);
    }
    const lhData = preprocess(
      pairedRuns.lh,
      combinedRoi
        ? (lhCount) => {
          lhRoi = Uint32Array.from(combinedRoi.filter((v) => v < lhCount));
          rhRoi = Uint32Array.from(combinedRoi.filter((v) => v >= lhCount).map((v) => v - lhCount));
          return lhRoi;
        }
        : lhRoi,
      { ...inputs, precision, arithmeticReference: reference },
    );
    const rhData = preprocess(pairedRuns.rh, rhRoi, { ...inputs, precision, arithmeticReference: reference });
    data = combinePreprocessed(lhData, rhData);
    nvertLh = data.nvertLh;
    if (lhRoi || rhRoi) {
      roi = combineLabels(lhRoi ?? [], rhRoi ?? [], data.nvertLh, data.nvertRh);
      if (!roi.length) throw new Error(`${inputs.roi?.name ?? "ROI"}: ROI label selects 0 vertices.`);
    }
  } else {
    roi = inputs.roi ? readLabel(inputs.roi) : null;
    seed = inputs.analysis === "cf" && inputs.seed ? readLabel(inputs.seed) : null;
    const keep = roi ? Uint32Array.from(new Set([...roi, ...(seed ?? [])])).sort() : null;
    data = preprocess(inputs.runs, keep, { ...inputs, precision, arithmeticReference: reference });
  }
  const space = volumetric ? "volume" : "surface";
  const spec = {
    kind: inputs.analysis,
    model: JSON.stringify(inputs.model),
    data: { volumes: data.volumes, vertices: data.kept ?? allVertices(data.totalVertices), courses: data.data, arithmeticReference: data.arithmeticReference },
    roi: roi ?? undefined,
    noiseCeiling: data.noiseCeiling ?? undefined,
    globalSignal: data.globalSignal ?? undefined,
    totalVertices: data.totalVertices,
    ...(volume ? { volume } : {}),
    ...(nvertLh !== null ? { nvertLh } : {}),
  };
  if (inputs.analysis === "cf") {
    if (requireGeometry && (!inputs.template || !seed || !inputs.surfaces?.area)) {
      throw new Error("Connective fields need a template map, a seed label and a surface area file.");
    }
    if (inputs.template && seed) {
      const template = fromFile(inputs.template, (bytes) => readBensonTemplate(bytes, hemisphere === "rh" ? "rh" : "lh"));
      if (template.vertices !== data.totalVertices) {
        throw new Error(`${inputs.template.name}: vertex count ${template.vertices} differs from the functional runs (${data.totalVertices}).`);
      }
      spec.seed = { vertices: seed, template };
      inputRecords.push(
        inputRecord({ role: "seed", name: inputs.seed.name, bytes: inputs.seed.bytes.byteLength }),
        inputRecord({ role: "template", name: inputs.template.name, bytes: inputs.template.bytes.byteLength }),
      );
    }
    if (inputs.surfaces?.area) {
      spec.area = fromFile(inputs.surfaces.area, readFreeSurferCurv);
      inputRecords.push(inputRecord({ role: "area", name: inputs.surfaces.area.name, bytes: inputs.surfaces.area.bytes.byteLength }));
    }
    if (requireGeometry && Number(inputs.model.Smoothing) > 0) {
      spec.surface = readSurface(inputs.surfaces);
      inputRecords.push(inputRecord({ role: "white", name: inputs.surfaces.white.name, bytes: inputs.surfaces.white.bytes.byteLength }));
    }
  } else {
    if (requireGeometry && !inputs.apertures) throw new Error("Add the stimulus apertures.");
    if (inputs.apertures) {
      inputRecords.push(inputRecord({ role: "apertures", name: inputs.apertures.name, bytes: inputs.apertures.bytes.byteLength }));
      spec.apertures = fromFile(inputs.apertures, (bytes) => {
        const apertures = readApertures(bytes, apertureFormat(inputs.apertures.name));
        try {
          return apertures.serialize();
        } finally {
          apertures.free();
        }
      });
    }
    if (inputs.vertexHrf) {
      const targetGeometry = { space, vertices: data.totalVertices, hemisphere, nvertLh, volume };
      validateMapSetGeometry(inputs.vertexHrf, targetGeometry, "Vertex-wise HRF maps");
      spec.vertexHrf = {
        values: [...inputs.vertexHrf.values],
        vertices: inputs.vertexHrf.vertices,
        data: inputs.vertexHrf.data,
      };
      hrfLine = `Vertex-wise HRF ${inputs.vertexHrf.label}: ${inputs.vertexHrf.values.join(", ")}`;
      vertexHrfMeta = {
        label: inputs.vertexHrf.label,
        sources: inputs.vertexHrf.sources ?? [],
        rows: [...inputs.vertexHrf.values],
      };
      inputRecords.push(inputRecord({ role: "vertexHrf", name: inputs.vertexHrf.label, bytes: inputs.vertexHrf.data.byteLength }));
    } else if (isSubjectHrf(inputs.model.Hrf)) {
      if (inputs.subjectHrf) {
        const fp = fromFile(inputs.subjectHrf, readOldSchoolHrf);
        spec.hrf = subjectHrfKernel(inputs.model, fp);
        hrfLine = `Subject HRF ${inputs.subjectHrf.name}: fP ${[...fp].join(", ")}`;
        subjectHrfMeta = { file: inputs.subjectHrf.name, fP: Array.from(fp) };
        inputRecords.push(inputRecord({ role: "subjectHrf", name: inputs.subjectHrf.name, bytes: inputs.subjectHrf.bytes.byteLength }));
      } else if (requireGeometry) {
        throw new Error(`Add the subject HRF ${inputs.model.Hrf}.mat.`);
      }
    }
    if (inputs.analysis === "prf" && inputs.seedFineFit) {
      const targetGeometry = { space, vertices: data.totalVertices, hemisphere, nvertLh, volume };
      const geometries = inputs.seedMeta?.geometries ?? (inputs.seedMeta?.geometry ? [inputs.seedMeta.geometry] : []);
      for (const geom of geometries) {
        validateMapSetGeometry(geom, targetGeometry, geom?.label ? `Seed maps (${geom.label})` : "Seed maps");
      }
      if (inputs.seedFineFit.vertices !== data.totalVertices) {
        throw new Error(`Seed maps have ${inputs.seedFineFit.vertices} ${space === "volume" ? "voxels" : "vertices"}, but the runs have ${data.totalVertices}.`);
      }
      spec.seedFineFit = {
        values: [...inputs.seedFineFit.values],
        vertices: inputs.seedFineFit.vertices,
        data: inputs.seedFineFit.data,
      };
      const seedQualityRow = inputs.seedMeta?.provenance?.qualityRow ?? inputs.seedFineFit.qualityRow ?? inputs.seedFineFit.values[0];
      seedLine = `Fine-fit seeds${inputs.seedMeta?.source ? ` from ${inputs.seedMeta.source}` : ""} (gate: ${seedQualityRow}): ${inputs.seedFineFit.values.slice(1).join(", ")}`;
      seedFineFitMeta = inputs.seedMeta?.provenance ?? {
        source: inputs.seedMeta?.source ?? null,
        rows: [...inputs.seedFineFit.values],
        qualityRow: seedQualityRow,
      };
      inputRecords.push(inputRecord({ role: "seedMap", name: inputs.seedMeta?.source ?? "seed_fine_fit", bytes: inputs.seedFineFit.data.byteLength }));
    }
  }
  return { spec, space, volume, backgroundBytes, nvertLh, convention, hemisphere, precision, data, roi, seed, hrfLine, seedLine, subjectHrfMeta, vertexHrfMeta, seedFineFitMeta, inputRecords, started, read: Date.now() };
}

/**
 * @param {JobInputs} inputs
 * @param {(done: number, total: number) => void} [onProgress] search-space points generated (prf)
 * @returns {Promise<Job>}
 */
export async function createJob(inputs, onProgress) {
  const { spec, space, volume, backgroundBytes, nvertLh, convention, hemisphere, precision, data, roi, seed, hrfLine, seedLine, subjectHrfMeta, vertexHrfMeta, seedFineFitMeta, inputRecords, started, read } = await prepareSpec(inputs);
  const unitWord = space === "volume" ? "voxels" : "vertices";
  const unitSingular = space === "volume" ? "voxel" : "vertex";

  let gridPoints = 0;
  const job = createSamsrfJob(spec, (done, total) => {
    gridPoints = total;
    onProgress?.(done, total);
  });
  const prepared = Date.now();
  // The first worker keeps this instance for its own shards.
  const appJob = {
    analysis: inputs.analysis,
    space,
    volume,
    backgroundBytes,
    nvertLh,
    units: job.vertexCount,
    vertexCount: data.totalVertices,
    outName: `${hemisphere}_${job.modelName}${job.outSuffix}`,
    hemisphere,
    coreVersion: coreVersion(),
    options: {
      hemisphere,
      ...(nvertLh !== null ? { nvertLh } : {}),
      normalise: inputs.normalise ? "zscore" : "none",
      combine: inputs.average ? "average" : "concatenate",
    },
    inputs: inputRecords,
    subjectHrf: subjectHrfMeta,
    vertexHrf: vertexHrfMeta,
    vertexHrfMaps: spec.vertexHrf ?? null,
    seedFineFit: seedFineFitMeta,
    precision,
    exportConvention: convention,
    arithmeticReference: job.arithmeticReference,
    fineFit: job.fineFit ?? null,
    summary: [
      `${inputs.runs.length} run${inputs.runs.length === 1 ? "" : "s"} of ${data.volumes} volumes on ${volume ? `${volume.dims.join("×")} (${data.totalVertices} voxels)` : `${data.totalVertices} vertices`}${inputs.runs.length > 1 ? `, ${inputs.average ? "averaged" : "concatenated"}` : ""}${inputs.normalise ? ", detrended and z-scored" : ""} (${seconds(read - started)})`,
      roi ? `ROI ${inputs.roi.name}: ${roi.length} ${unitWord}` : `No ROI: every ${unitSingular} is analysed`,
      ...(seed ? [`Seed ${inputs.seed.name}: ${seed.length} vertices`] : []),
      ...(hrfLine ? [hrfLine] : []),
      ...(seedLine ? [seedLine] : []),
      `Analysis ${job.modelName}${job.outSuffix}: ${job.vertexCount} ${unitWord}, maps ${job.values.join(", ")}`,
      ...(job.fineFit ? [`Fine fit: ${formatFineFitSummary(job.fineFit)}`] : []),
      `Arithmetic reference: ${job.arithmeticReference}`,
      `Map export: ${convention}; data precision: ${precision === "single" ? "MATLAB single" : "double"}`,
      ...(gridPoints ? [`Search space: ${gridPoints} grid points per worker (${seconds(prepared - read)})`] : []),
    ],
    spec,
    prepared,
  };
  cached = { key: appJob, job };
  return appJob;
}

/**
 * @param {Job} job
 * @param {number} start
 * @param {number} end
 * @param {(done: number) => void} onProgress units finished in this shard so far
 * @returns {Promise<Shard>}
 */
export async function runShard(job, start, end, onProgress) {
  const handle = await jobHandle(job);
  return handle.run(start, end, (done) => onProgress(done));
}

/** @param {Job} job @param {Shard[]} shards @returns {Promise<Result>} */
export async function mergeShards(job, shards) {
  const handle = await jobHandle(job);
  const merged = handle.merge(shards);
  const { maps, arithmeticReference: reference } = merged;
  const vertices = maps.vertices;
  const isVolume = job.space === "volume";
  const rows = maps.values.map((name, row) => ({ name, values: Float32Array.from(maps.data.subarray(row * vertices, (row + 1) * vertices)) }));
  const derived = polarAndEccentricity(maps, job.exportConvention);
  if (derived) {
    rows.push({ name: "Polar", values: Float32Array.from(derived.polar) }, { name: "Eccentricity", values: Float32Array.from(derived.eccentricity) });
  }
  const hasSplitBi = !isVolume && job.hemisphere === "bi" && Number.isInteger(job.nvertLh) && job.nvertLh > 0 && job.nvertLh < vertices;
  let exported;
  let mapFiles;
  let files;
  if (isVolume) {
    exported = exportNiis(maps, job.outName, job.volume, null, job.exportConvention);
    mapFiles = buildMapFiles(job.outName, maps.values, exported, "nii");
    const mapOfFile = new Map(Object.entries(mapFiles).map(([mapName, fileName]) => [fileName, mapName]));
    files = exported.map(({ name, bytes }) => ({ name, bytes, map: mapOfFile.get(name) }));
  } else if (hasSplitBi) {
    // Match SamSrfAnalysis + samsrf_hemi_srfs: export separate lh_ and rh_ GIfTIs alongside bi_ lossless.
    const split = splitMaps(maps, job.nvertLh);
    const lhPrefix = job.outName.replace(/^bi_/i, "lh_");
    const rhPrefix = job.outName.replace(/^bi_/i, "rh_");
    const lhExp = exportGiis(split.lh, lhPrefix, null, job.exportConvention);
    const rhExp = exportGiis(split.rh, rhPrefix, null, job.exportConvention);
    const lhMapFiles = buildMapFiles(lhPrefix, maps.values, lhExp, "gii");
    const rhMapFiles = buildMapFiles(rhPrefix, maps.values, rhExp, "gii");
    mapFiles = {
      ...Object.fromEntries(Object.entries(lhMapFiles).map(([mapName, fileName]) => [`lh:${mapName}`, fileName])),
      ...Object.fromEntries(Object.entries(rhMapFiles).map(([mapName, fileName]) => [`rh:${mapName}`, fileName])),
    };
    const mapOfFile = new Map([
      ...Object.entries(lhMapFiles).map(([mapName, fileName]) => [fileName, mapName]),
      ...Object.entries(rhMapFiles).map(([mapName, fileName]) => [fileName, mapName]),
    ]);
    exported = [...lhExp, ...rhExp];
    files = exported.map(({ name, bytes }) => ({ name, bytes, map: mapOfFile.get(name) }));
  } else {
    exported = exportGiis(maps, job.outName, null, job.exportConvention);
    mapFiles = buildMapFiles(job.outName, maps.values, exported, "gii");
    const mapOfFile = new Map(Object.entries(mapFiles).map(([mapName, fileName]) => [fileName, mapName]));
    files = exported.map(({ name, bytes }) => ({ name, bytes, map: mapOfFile.get(name) }));
  }
  return {
    outName: job.outName,
    hemisphere: job.hemisphere,
    nvertLh: job.nvertLh ?? null,
    space: job.space ?? "surface",
    volume: job.volume ?? null,
    backgroundBytes: job.backgroundBytes ?? null,
    coreVersion: job.coreVersion,
    precision: job.precision,
    exportConvention: job.exportConvention,
    arithmeticReference: reference,
    fineFit: job.fineFit ?? null,
    options: job.options,
    inputs: job.inputs,
    subjectHrf: job.subjectHrf,
    vertexHrf: job.vertexHrf ?? null,
    seedFineFit: job.seedFineFit ?? null,
    vertexCount: vertices,
    analysedVertices: job.units,
    rawMaps: maps.values,
    mapFiles,
    merged: {
      maps,
      raw: merged.raw ?? null,
      analysed: merged.analysed ?? null,
      imaginary: merged.imaginary ?? null,
      precision: job.precision,
      arithmeticReference: reference,
      ...(job.volume ? { volume: job.volume } : {}),
      ...(job.vertexHrfMaps ? { vertexHrf: job.vertexHrfMaps } : {}),
    },
    maps: rows,
    files,
    lossless: { name: losslessName(job.outName), bytes: writeLossless(merged, { precision: job.precision, volume: job.volume ?? null, vertexHrf: job.vertexHrfMaps ?? null }) },
    summary: [`Analysed ${job.units} ${isVolume ? "voxels" : "vertices"} in ${seconds(Date.now() - job.prepared)}`],
  };
}

// ---- Inputs ----

/** The wasm Job of this worker, built from the job's spec the first time a worker needs it. */
let cached = null;

async function jobHandle(job) {
  if (cached?.key === job) return cached.job;
  await init();
  cached?.job.free();
  cached = null;
  cached = { key: job, job: createSamsrfJob(job.spec) };
  return cached.job;
}

async function decompressFile(file) {
  try {
    return await decompressNifti(file.bytes);
  } catch (error) {
    throw new Error(`${file.name}: ${error.message}`, { cause: error });
  }
}

/** Wrap a reader's error with the file name. */
function fromFile(file, read) {
  try {
    return read(file.bytes);
  } catch (error) {
    throw new Error(`${file.name}: ${error.message}`, { cause: error });
  }
}

function readLabel(file) {
  return fromFile(file, readFreeSurferLabel).vertices;
}

/** Combine the runs as samsrf_gii2srf does, one run in WebAssembly memory at a time. */
function preprocess(runs, keepOrSelector, { normalise, average, precision, arithmeticReference: reference }) {
  let accumulator = null;
  let resolvedKeep = null;
  let emptySideMeta = null;
  try {
    for (const file of runs) {
      const run = fromFile(file, readGiftiRun);
      try {
        if (resolvedKeep === null && !accumulator && !emptySideMeta) {
          resolvedKeep = typeof keepOrSelector === "function" ? keepOrSelector(run.vertices) : keepOrSelector;
          if (resolvedKeep && resolvedKeep.length === 0) {
            emptySideMeta = { totalVertices: run.vertices, volumes: run.volumes, runs: 0 };
          }
        }
        if (emptySideMeta) {
          if (run.vertices !== emptySideMeta.totalVertices) {
            throw new Error(`${file.name}: vertex count ${run.vertices} differs from ${emptySideMeta.totalVertices}.`);
          }
          if (average && run.volumes !== emptySideMeta.volumes) {
            throw new Error(`${file.name}: volume count ${run.volumes} differs from ${emptySideMeta.volumes}.`);
          }
          emptySideMeta.runs += 1;
          if (!average && emptySideMeta.runs > 1) emptySideMeta.volumes += run.volumes;
        } else {
          accumulator ??= new RunAccumulator(run.vertices, resolvedKeep, {
            normalise: normalise ? "zscore" : "none",
            combine: average ? "average" : "concatenate",
            noiseCeiling: true,
            globalSignal: true,
            precision,
            arithmeticReference: reference,
          });
          fromFile(file, () => accumulator.pushRun(run));
        }
      } finally {
        run.free();
      }
    }
    if (emptySideMeta) {
      return {
        kept: new Uint32Array(0),
        totalVertices: emptySideMeta.totalVertices,
        runs: emptySideMeta.runs,
        volumes: emptySideMeta.volumes,
        vertices: 0,
        data: new Float64Array(0),
        noiseCeiling: emptySideMeta.runs >= 2 ? new Float64Array(0) : null,
        globalSignal: null,
        arithmeticReference: reference,
      };
    }
    return accumulator.finish();
  } finally {
    accumulator?.free();
  }
}

function allVertices(count) {
  return Uint32Array.from({ length: count }, (_, index) => index);
}

/**
 * A surface as the analysis reads it (SamSrf's fs_read_surf, or a GIfTI mesh), for the
 * viewer: float32 xyz per vertex and three vertex indices per face.
 * @param {NamedBytes} file
 * @returns {Promise<{ vertices: Float32Array, faces: Uint32Array }>}
 */
export async function readSurfaceMesh(file) {
  await init();
  const mesh = fromFile(file, /\.gii$/i.test(file.name) ? readGiftiSurface : readFreeSurferSurface);
  if (mesh.faceSize !== 3) throw new Error(`${file.name}: the viewer draws triangle meshes only.`);
  return { vertices: Float32Array.from(mesh.vertices), faces: mesh.faces };
}

function readSurface(surfaces) {
  const file = surfaces.white;
  if (!file) throw new Error("Smoothing needs the white surface.");
  const mesh = fromFile(file, /\.gii$/i.test(file.name) ? readGiftiSurface : readFreeSurferSurface);
  if (mesh.faceSize !== 3) throw new Error(`${file.name}: smoothing needs a triangle mesh.`);
  return { vertices: mesh.vertices, faces: mesh.faces };
}

function apertureFormat(name) {
  if (/\.mat$/i.test(name)) return "mat";
  if (/\.gif$/i.test(name)) return "gif";
  if (/\.nii(\.gz)?$/i.test(name)) return "nii";
  throw new Error(`${name}: apertures must be a .mat, NIfTI or GIF file.`);
}

function formatFineFitSummary(meta) {
  if (!meta || typeof meta !== "object") return "unknown";
  if (meta.algorithm === "coarse-only") return "coarse only";
  if (meta.algorithm === "hooke-jeeves" && Array.isArray(meta.steps)) {
    return `hooke-jeeves (${meta.steps.length} dims, ${meta.maxIterations} iter × ${meta.maxShrinks} shrinks)`;
  }
  return meta.algorithm ?? "unknown";
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}
