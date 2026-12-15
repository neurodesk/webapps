import { DEFAULT_METHOD, METHODS, deface as defacePipeline } from '@neurodesk/deface';
import { decodeNiftiBuffer, parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { createSha256 } from '@neurodesk/webapp-components/file-io/hash';
import { assertReportClean, buildReport, REPORT_TSV_HEADER } from './audit.js';
import { createLedger, scanResidual } from './ledger.js';
import { datasetFiles, ResidualIdentifierError, seriesOutputs } from './outputs.js';
import { detectCollisions } from './plan.js';
import { createUidMapper, defaultPolicy, harvestSidecar } from './scrub.js';
import { createZipSink } from './sinks.js';
import { parseSidecarJson, wrapSidecarEntry } from './sidecar-json.js';
import { hasBurnedInAnnotation } from './study.js';

function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const hash = createSha256();
  hash.update(view);
  return hash.hex();
}

// Some worker RPCs never settle after termination. Reject the pending wait so
// processSeries can release the worker in its finally block.
async function interruptible(operation, signal) {
  if (!signal) return operation;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function directVolume(series) {
  const file = await series.files[0].file();
  const volume = { nifti: new Uint8Array(await file.arrayBuffer()), json: series.sidecar };
  for (const key of ['bval', 'bvec']) {
    const entry = series.companions?.[key];
    if (entry) volume[key] = await (await entry.file()).text();
  }
  return volume;
}

function reportFiles(report, ledger) {
  assertReportClean(report, ledger);
  const rows = report.series.map(row => [row.participant, row.session, row.status, row.defaced, row.outputs.join(',')].join('\t'));
  const tsv = [REPORT_TSV_HEADER, ...rows].join('\n') + '\n';
  return [
    ['deidentification_report.tsv', tsv],
    // Write the completion marker last, after all other outputs have closed.
    ['deidentification_report.json', JSON.stringify(report, null, 2) + '\n'],
  ].map(([path, text]) => {
    const file = { path, bytes: new TextEncoder().encode(text) };
    if (scanResidual(file, ledger).length) throw new ResidualIdentifierError();
    return file;
  });
}

class SeriesError extends Error {
  constructor(reasonCode) {
    super(reasonCode);
    this.reasonCode = reasonCode;
  }
}

function resolveMethod(item, options) {
  return item.deface === 'default' ? options.method ?? DEFAULT_METHOD : item.deface;
}

// A robustfov crop can move the origin. Compare corresponding voxels only,
// otherwise cropping an unchanged image could look like face removal.
function cropOrigin(source, output) {
  const origin = [];
  for (let axis = 0; axis < 3; axis++) {
    let projection = 0;
    let lengthSquared = 0;
    for (let row = 0; row < 3; row++) {
      const coefficient = source.affine[row][axis];
      projection += coefficient * (output.affine[row][3] - source.affine[row][3]);
      lengthSquared += coefficient ** 2;
      if (!(Math.abs(output.affine[row][axis] - coefficient) < 0.001)) throw new SeriesError('defacing-geometry');
    }
    const offset = Math.round(projection / lengthSquared);
    if (!Number.isInteger(offset) || offset < 0 || offset + output.dims[axis + 1] > source.dims[axis + 1]) {
      throw new SeriesError('defacing-geometry');
    }
    origin.push(offset);
  }
  for (let row = 0; row < 3; row++) {
    const expected = origin.reduce((sum, n, i) => sum + n * source.affine[row][i], source.affine[row][3]);
    if (!(Math.abs(expected - output.affine[row][3]) < 0.001)) throw new SeriesError('defacing-geometry');
  }
  return origin;
}

function verifyDefacing(input, image, method) {
  const before = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const after = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const source = parseNiftiHeader(before);
  const output = parseNiftiHeader(after);
  const stride = source.bitpix / 8;
  const reader = { 2: 'getUint8', 4: 'getInt16', 8: 'getInt32', 16: 'getFloat32', 64: 'getFloat64',
    256: 'getInt8', 512: 'getUint16', 768: 'getUint32' }[source.datatype];
  const total = h => h.dims.slice(1, h.dims[0] + 1).reduce((a, b) => a * b, 1);
  const valid = (h, data) => h.dims[0] >= 3 && h.dims[0] <= 7 && h.dims.slice(1, h.dims[0] + 1).every(n => n > 0)
    && Number.isInteger(h.voxOffset) && h.voxOffset >= 352 && h.voxOffset + total(h) * stride <= data.byteLength;
  const spatialUnit = h => (h.xyztUnits & 7) || 2;
  if (!reader || !Number.isInteger(stride) || stride < 1 || !valid(source, before) || !valid(output, after)
      || source.bitpix !== output.bitpix || source.datatype !== output.datatype
      || spatialUnit(source) !== spatialUnit(output)
      || source.dims.slice(0, source.dims[0] + 1).some((n, i) =>
        !(METHODS[method].robustfov && i >= 1 && i <= 3) && output.dims[i] !== n)) {
    throw new SeriesError('defacing-geometry');
  }
  const [dx, dy, dz] = cropOrigin(source, output);
  const frameVoxels = output.nx * output.ny * output.nz;
  const frames = total(output) / frameVoxels;
  const minChanged = Math.min(50, Math.ceil(frameVoxels * 0.0005));
  const sameScaling = source.sclSlope === output.sclSlope && source.sclInter === output.sclInter;
  const isPhysicallyZero = (raw, scaled, slope, inter, maxEps) => {
    const cancelEps = inter !== 0 ? 2e-6 * (Math.abs(raw * slope) + Math.abs(inter)) : 0;
    const eps = Math.max(1e-4, Math.min(maxEps, cancelEps));
    return Math.abs(scaled) <= eps;
  };
  let dest = output.voxOffset;
  for (let frame = 0; frame < frames; frame++) {
    let maxAbs = 0;
    let minA = Infinity;
    let maxA = -Infinity;
    let finiteN = 0;
    let a0 = 0;
    let b0 = 0;
    let sA = 0;
    let sB = 0;
    let sAA = 0;
    let sAB = 0;
    let passDest = dest;
    for (let z = 0; z < output.nz; z++) {
      for (let y = 0; y < output.ny; y++) {
        const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
        let src = source.voxOffset + index * stride;
        for (let x = 0; x < output.nx; x++, src += stride, passDest += stride) {
          const a = before[reader](src, source.littleEndian) * source.sclSlope + source.sclInter;
          const b = after[reader](passDest, output.littleEndian) * output.sclSlope + output.sclInter;
          if (!Number.isFinite(a)) continue;
          if (Math.abs(a) > maxAbs) maxAbs = Math.abs(a);
          if (a < minA) minA = a;
          if (a > maxA) maxA = a;
          if (!Number.isFinite(b)) continue;
          if (finiteN === 0) {
            a0 = a;
            b0 = b;
          }
          const da = a - a0;
          const db = b - b0;
          sA += da;
          sB += db;
          sAA += da * da;
          sAB += da * db;
          finiteN++;
        }
      }
    }
    const varA = finiteN > 1 ? sAA - (sA * sA) / finiteN : 0;
    const covAB = finiteN > 1 ? sAB - (sA * sB) / finiteN : 0;
    const hasAffine = varA > 1e-12;
    const alpha = hasAffine ? covAB / varA : 0;
    const beta = hasAffine ? (b0 + sB / finiteN) - alpha * (a0 + sA / finiteN) : 0;
    const affineEps = Math.max(1e-3, maxAbs * 0.005);
    const span = maxA > minA ? maxA - minA : 0;
    const binOf = val => (span > 0 ? Math.min(1023, Math.max(0, Math.floor(((val - minA) / span) * 1024))) : 0);
    const isFloatType = source.datatype === 16 || source.datatype === 64;
    const zeroedHist = new Uint32Array(1024);
    const retainedHist = new Uint32Array(1024);
    const zeroedCounts = new Map();
    let zeroedOverflow = false;
    let hasNonIntegerFloat = false;
    let minZeroed = Infinity;
    let maxZeroed = -Infinity;
    const maxZeroEps = Math.max(1e-4, maxAbs * 0.005);
    const maxDiffEps = Math.max(1e-4, maxAbs * 1e-4);
    const significantFloor = Math.max(1e-4, maxAbs * 0.01);
    let changed = 0;
    let rawChanged = 0;
    let zeroed = 0;
    let retained = 0;
    let unchangedNonZero = 0;
    let affineOutliers = 0;
    const recordRetained = val => {
      retainedHist[binOf(val)]++;
      if (isFloatType && !Number.isInteger(val)) hasNonIntegerFloat = true;
    };
    const recordZeroed = val => {
      zeroedHist[binOf(val)]++;
      if (val < minZeroed) minZeroed = val;
      if (val > maxZeroed) maxZeroed = val;
      if (isFloatType && !Number.isInteger(val)) hasNonIntegerFloat = true;
      const key = val === 0 ? 0 : val;
      const prev = zeroedCounts.get(key);
      if (prev !== undefined) zeroedCounts.set(key, prev + 1);
      else if (zeroedCounts.size < 65536) zeroedCounts.set(key, 1);
      else zeroedOverflow = true;
    };
    const frameStartDest = dest;
    for (let z = 0; z < output.nz; z++) {
      for (let y = 0; y < output.ny; y++) {
        const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
        let src = source.voxOffset + index * stride;
        for (let x = 0; x < output.nx; x++, src += stride, dest += stride) {
          const rawA = before[reader](src, source.littleEndian);
          const rawB = after[reader](dest, output.littleEndian);
          const a = rawA * source.sclSlope + source.sclInter;
          const b = rawB * output.sclSlope + output.sclInter;
          const finiteA = Number.isFinite(a);
          const finiteB = Number.isFinite(b);
          if (hasAffine && finiteA && finiteB && Math.abs(b - (alpha * a + beta)) > affineEps) affineOutliers++;
          const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps);
          const outZero = physZeroB || (rawB === 0 && sameScaling);
          if (finiteB && !outZero) retained++;
          if (rawA === rawB && sameScaling) {
            if (finiteB && !outZero) {
              unchangedNonZero++;
              if (finiteA) recordRetained(a);
            }
            continue;
          }
          if (!finiteA || !finiteB) continue;
          if (!sameScaling) {
            const rawDiffEps = 2e-6 * (
              Math.abs(a) + Math.abs(b)
              + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)
            );
            const diffEps = Math.max(1e-4, Math.min(maxDiffEps, rawDiffEps));
            if (Math.abs(a - b) <= diffEps) {
              if (!outZero) {
                unchangedNonZero++;
                recordRetained(a);
              }
              continue;
            }
          } else if (a === b) {
            if (!outZero) {
              unchangedNonZero++;
              recordRetained(a);
            }
            continue;
          }
          changed++;
          if (rawA === rawB) continue;
          rawChanged++;
          const srcZero = rawA === 0 || isPhysicallyZero(rawA, a, source.sclSlope, source.sclInter, maxZeroEps);
          const droppedToZero = (rawB === 0 && sameScaling) || (physZeroB && Math.abs(b) <= Math.abs(a) * 0.01);
          if (!srcZero && droppedToZero && Math.abs(a) >= significantFloor) {
            zeroed++;
            recordZeroed(a);
          }
        }
      }
    }
    const isContinuousFloat = isFloatType && hasNonIntegerFloat && (zeroedOverflow || zeroedCounts.size * 2 > zeroed);
    let overlapZeroed = 0;
    if (!isContinuousFloat) {
      if (zeroedCounts.size > 0 && retained > 0) {
        const matchedKeys = new Set();
        let scanDest = frameStartDest;
        for (let z = 0; z < output.nz && matchedKeys.size < zeroedCounts.size; z++) {
          for (let y = 0; y < output.ny && matchedKeys.size < zeroedCounts.size; y++) {
            const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
            let src = source.voxOffset + index * stride;
            for (let x = 0; x < output.nx && matchedKeys.size < zeroedCounts.size; x++, src += stride, scanDest += stride) {
              const rawA = before[reader](src, source.littleEndian);
              const a = rawA * source.sclSlope + source.sclInter;
              const key = a === 0 ? 0 : a;
              if (!zeroedCounts.has(key) || matchedKeys.has(key)) continue;
              const rawB = after[reader](scanDest, output.littleEndian);
              const b = rawB * output.sclSlope + output.sclInter;
              if (!Number.isFinite(b)) continue;
              const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps);
              const outZero = physZeroB || (rawB === 0 && sameScaling);
              if (outZero) continue;
              if ((rawA === rawB && sameScaling) || (sameScaling && a === b)) {
                matchedKeys.add(key);
              } else if (!sameScaling) {
                const rawDiffEps = 2e-6 * (
                  Math.abs(a) + Math.abs(b)
                  + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)
                );
                const diffEps = Math.max(1e-4, Math.min(maxDiffEps, rawDiffEps));
                if (Math.abs(a - b) <= diffEps) matchedKeys.add(key);
              }
            }
          }
        }
        for (const key of matchedKeys) overlapZeroed += zeroedCounts.get(key);
      }
    } else {
      let binOverlapZeroed = 0;
      for (let i = 0; i < 1024; i++) {
        if (zeroedHist[i] > 0 && retainedHist[i] > 0) binOverlapZeroed += zeroedHist[i];
      }
      const zoomSpan = maxZeroed > minZeroed ? maxZeroed - minZeroed : 0;
      if (zoomSpan > 0 && retained > 0) {
        const zoomZeroedHist = new Uint32Array(1024);
        const zoomRetainedHist = new Uint32Array(1024);
        const zoomBinOf = val => Math.min(1023, Math.max(0, Math.floor(((val - minZeroed) / zoomSpan) * 1024)));
        let scanDest = frameStartDest;
        for (let z = 0; z < output.nz; z++) {
          for (let y = 0; y < output.ny; y++) {
            const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
            let src = source.voxOffset + index * stride;
            for (let x = 0; x < output.nx; x++, src += stride, scanDest += stride) {
              const rawA = before[reader](src, source.littleEndian);
              const a = rawA * source.sclSlope + source.sclInter;
              if (!Number.isFinite(a) || a < minZeroed || a > maxZeroed) continue;
              const rawB = after[reader](scanDest, output.littleEndian);
              const b = rawB * output.sclSlope + output.sclInter;
              if (!Number.isFinite(b)) continue;
              const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps);
              const outZero = physZeroB || (rawB === 0 && sameScaling);
              const sameVal = (rawA === rawB && sameScaling) || (sameScaling && a === b) || (!sameScaling && Math.abs(a - b) <= Math.max(1e-4, Math.min(maxDiffEps, 2e-6 * (Math.abs(a) + Math.abs(b) + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)))));
              if (sameVal) {
                if (!outZero) zoomRetainedHist[zoomBinOf(a)]++;
              } else if (rawA !== rawB) {
                const srcZero = rawA === 0 || isPhysicallyZero(rawA, a, source.sclSlope, source.sclInter, maxZeroEps);
                const droppedToZero = (rawB === 0 && sameScaling) || (physZeroB && Math.abs(b) <= Math.abs(a) * 0.01);
                if (!srcZero && droppedToZero && Math.abs(a) >= significantFloor) zoomZeroedHist[zoomBinOf(a)]++;
              }
            }
          }
        }
        let zoomOverlapZeroed = 0;
        for (let i = 0; i < 1024; i++) {
          if (zoomZeroedHist[i] > 0 && zoomRetainedHist[i] > 0) zoomOverlapZeroed += zoomZeroedHist[i];
        }
        overlapZeroed = Math.min(binOverlapZeroed, zoomOverlapZeroed);
      } else {
        overlapZeroed = binOverlapZeroed;
      }
    }
    if (retained === 0) throw new SeriesError('defacing-failed');
    if (rawChanged < minChanged || changed < minChanged || zeroed * 2 < changed || unchangedNonZero * 2 < retained
        || (hasAffine && Math.abs(alpha) > 1e-6 && affineOutliers < minChanged)
        || overlapZeroed * 2 < changed) {
      throw new SeriesError('defacing-unchanged');
    }
  }
}

async function defaceVolume(volume, item, driver, options) {
  const { signal, onProgress } = options;
  const raw = volume.nifti ?? volume.bytes ?? volume.image?.bytes;
  const input = new Uint8Array(await decodeNiftiBuffer(raw));
  const method = resolveMethod(item, options);
  if (method === 'none') {
    if (options.allowUndefaced !== true) throw new SeriesError('undefaced-not-allowed');
    return { ...volume, nifti: input, defaced: false };
  }
  if (!Object.hasOwn(METHODS, method)) throw new Error('A defacing method is required to export an image.');
  signal?.throwIfAborted();
  const deface = driver.deface?.bind(driver) ?? defacePipeline;
  const output = await interruptible(deface({
    ...options.runtimes, input: input.slice(), method, item, signal, onProgress,
  }), signal);
  signal?.throwIfAborted();
  const bytes = output?.image?.bytes ?? output?.bytes ?? output?.nifti ?? output;
  if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) throw new Error('Defacing produced no image.');
  const image = new Uint8Array(await decodeNiftiBuffer(bytes));
  try {
    verifyDefacing(input, image, method);
  } catch (error) {
    if (error instanceof SeriesError) throw error;
    throw new SeriesError('defacing-geometry');
  }
  return { ...volume, nifti: image, defaced: true };
}

async function processSeries(item, options) {
  const { signal, createWorker } = options;
  const driver = createWorker ? await createWorker(item, { signal }) : options.tools ?? options;
  let stage = 'conversion-failed';
  try {
    signal?.throwIfAborted();
    if (item.series.isBurnedIn || item.series.incompleteHeader) throw new SeriesError('unsafe-source');
    const converted = item.series.kind === 'nifti' ? await directVolume(item.series)
      : await interruptible(driver.convert(item, { signal, onProgress: options.onProgress }), signal);
    const volumes = Array.isArray(converted) ? converted : converted?.volumes ?? [converted];
    if (!volumes.length) throw new Error('No images produced.');
    // Validate and harvest EVERY parseable sidecar in the series before rejecting any volume,
    // so an unsafe early echo never suppresses identifier discovery from a later echo.
    let sidecarFailure = null;
    for (const volume of volumes) {
      const rawJson = volume.json ?? volume.sidecar;
      if (rawJson === undefined || rawJson === null) continue;
      let parsed;
      let hasDuplicates = false;
      let rawEntries = null;
      try {
        if (typeof rawJson === 'string') {
          const info = parseSidecarJson(rawJson);
          parsed = info.value;
          hasDuplicates = info.hasDuplicates;
          rawEntries = info.entries;
        } else {
          parsed = rawJson;
        }
      } catch {
        sidecarFailure ??= new SeriesError('invalid-sidecar');
        continue;
      }
      if (rawEntries) {
        for (const entry of rawEntries) {
          const wrapped = wrapSidecarEntry(entry);
          harvestSidecar(wrapped, options.ledger, { allowPatientIdAsCode: options.allowPatientIdAsCode });
          if (hasBurnedInAnnotation(wrapped)) sidecarFailure = new SeriesError('unsafe-source');
        }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (parsed && typeof parsed === 'object') {
          harvestSidecar(parsed, options.ledger, { allowPatientIdAsCode: options.allowPatientIdAsCode });
          if (hasBurnedInAnnotation(parsed)) sidecarFailure = new SeriesError('unsafe-source');
        }
        sidecarFailure ??= new SeriesError('invalid-sidecar');
        continue;
      }
      if (!rawEntries) {
        harvestSidecar(parsed, options.ledger, { allowPatientIdAsCode: options.allowPatientIdAsCode });
        if (hasBurnedInAnnotation(parsed)) sidecarFailure = new SeriesError('unsafe-source');
      }
      if (hasDuplicates) sidecarFailure ??= new SeriesError('invalid-sidecar');
    }
    if (sidecarFailure) throw sidecarFailure;
    const files = [];
    const keptDatesByPath = new Map();
    const defacedFlags = [];
    const audit = { removedFields: [], keptExemptFields: [], keptFreeTextTokens: [] };
    for (const original of volumes) {
      signal?.throwIfAborted();
      stage = 'defacing-failed';
      const final = await defaceVolume(original, item, driver, options);
      stage = 'invalid-sidecar';
      const result = await interruptible(seriesOutputs(item, final, options), signal);
      defacedFlags.push(final.defaced);
      files.push(...result.files);
      const scanDates = result.sidecar.AcquisitionDateTime
        ? { ...result.keptDates, AcquisitionDateTime: result.sidecar.AcquisitionDateTime }
        : result.keptDates;
      for (const file of result.files) keptDatesByPath.set(file.path, scanDates);
      for (const key of Object.keys(audit)) audit[key].push(...result[key]);
    }
    const defaced = volumes.length > 0 && defacedFlags.every(Boolean);
    return { files, keptDatesByPath, ...audit, defaced };
  } catch (error) {
    if (error instanceof SeriesError || error instanceof ResidualIdentifierError || error?.name === 'AbortError') throw error;
    throw new SeriesError(stage === 'invalid-sidecar' && error.code === 'UNSUPPORTED_SUFFIX' ? 'unsupported-suffix' : stage);
  } finally {
    if (driver.dispose) await driver.dispose();
    else if (createWorker) await driver.terminate?.();
  }
}

export async function runStudy(options) {
  const sink = options.sink ?? createZipSink();
  try {
    return await exportStudy(options, sink);
  } catch (error) {
    await sink.abort?.();
    throw error;
  }
}

async function exportStudy(options, sink) {
  const { plan, signal, onProgress } = options;
  if (!plan || plan.errors?.length || plan.items.some(item => item.include && item.errors?.length)) throw new Error('Resolve blocking plan errors before export.');
  const allowPatientIdAsCode = (options.allowPatientIdAsCode ?? plan.allowPatientIdAsCode) === true;
  const primaryPatientIds = new Set(plan.items.map(item => item.series?.patientId).filter(Boolean));
  const ledger = allowPatientIdAsCode
    ? options.ledger?.withoutPatientId(primaryPatientIds) ?? createLedger([], { allowedPatientCodes: primaryPatientIds })
    : options.ledger ?? createLedger();
  for (const seed of plan.ledgerSeeds ?? []) ledger.add(seed);
  for (const item of plan.items) if (item.series.patientId) ledger.add('PatientID', item.series.patientId);
  const policy = defaultPolicy(options.policy);
  const context = { ...options, allowPatientIdAsCode, ledger, policy, uidMapper: options.uidMapper ?? createUidMapper() };
  const results = [];
  const completed = [];
  const written = new Set();
  const writtenRecords = [];
  const items = plan.items.filter(item => item.include);
  async function write(files, keptDatesByPath = null) {
    const ledgerRevision = ledger.revision;
    for (const file of files) {
      signal?.throwIfAborted();
      const view = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
      // Compute byteLength and SHA-256 BEFORE handing a copy to the sink so a custom sink
      // mutating its input buffer cannot defeat final readback verification.
      const byteLength = view.byteLength;
      const sha256 = keptDatesByPath ? sha256Hex(view) : null;
      await sink.write(file.path, view.slice());
      written.add(file.path.toLowerCase());
      if (keptDatesByPath) {
        writtenRecords.push({
          path: file.path,
          keptDates: keptDatesByPath.get(file.path) ?? {},
          ledgerRevision,
          byteLength,
          sha256,
        });
      }
    }
  }
  signal?.throwIfAborted();
  if (detectCollisions(items).length) throw new Error('Output collision.');
  for (const [index, item] of items.entries()) {
    signal?.throwIfAborted();
    onProgress?.({ done: index, total: items.length, stage: 'series' });
    const row = { id: item.id, method: resolveMethod(item, options), participant: item.participant, session: item.session, outputs: [] };
    let processed;
    try {
      processed = await processSeries(item, context);
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      row.status = error instanceof ResidualIdentifierError ? 'blocked' : 'failed';
      row.reasonCode = row.status === 'blocked' ? 'residual-identifier'
        : error instanceof SeriesError ? error.reasonCode : 'conversion-failed';
    }
    signal?.throwIfAborted();
    // Sink errors and collisions are fatal. Never retry a partial write as a new series.
    if (processed) {
      row.outputs = processed.files.map(file => file.path);
      if (detectCollisions(row.outputs).length || row.outputs.some(path => written.has(path.toLowerCase()))) {
        throw new Error('Converted output collision.');
      }
      row.status = 'completed';
      row.defaced = processed.defaced;
      row.removedFields = processed.removedFields;
      row.keptExemptFields = processed.keptExemptFields;
      row.keptFreeTextTokens = processed.keptFreeTextTokens;
      await write(processed.files, processed.keptDatesByPath);
      completed.push(item);
    }
    const [result] = buildReport([row], policy, context).series;
    results.push(result);
    options.onResult?.(result, item);
    if (sink.kind === 'folder' && item.participant !== items[index + 1]?.participant && index + 1 < items.length) {
      await write(reportFiles(buildReport(results, policy, { ...context, status: 'incomplete' }), ledger));
    }
  }
  // If later series added identifiers or new identifier keys to the ledger after earlier files were
  // written, re-check those files against the final ledger before committing. Fail closed if the sink
  // cannot be read back for re-verification.
  const finalRevision = ledger.revision;
  if (writtenRecords.some(rec => rec.ledgerRevision < finalRevision)) {
    if (typeof sink.read !== 'function') {
      throw new Error('Cannot re-verify written outputs against newly discovered identifiers because the output sink is not readable.');
    }
    for (const rec of writtenRecords) {
      if (rec.ledgerRevision >= finalRevision) continue;
      signal?.throwIfAborted();
      const bytes = await sink.read(rec.path);
      if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer)) {
        throw new Error('Output sink returned unreadable bytes during final verification.');
      }
      const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (view.byteLength !== rec.byteLength || sha256Hex(view) !== rec.sha256) {
        throw new Error('Output sink readback did not match written bytes during final verification.');
      }
      if (scanResidual({ path: rec.path, bytes: view }, ledger, { policy, keptDates: rec.keptDates }).length) {
        throw new ResidualIdentifierError();
      }
    }
  }
  const report = buildReport(results, policy, { ...context, status: 'complete' });
  const reports = reportFiles(report, ledger);
  await write(datasetFiles(completed, { layout: plan.layout, datasetName: plan.datasetName, ledger }));
  await write(reports);
  signal?.throwIfAborted();
  const output = await (sink.close ?? sink.finalize)?.call(sink);
  onProgress?.({ done: items.length, total: items.length, stage: 'complete' });
  return { report, results, output, sink, blob: sink.kind === 'zip' ? output : undefined };
}
