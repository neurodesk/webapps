import { DEFAULT_METHOD, METHODS, deface as defacePipeline } from '@neurodesk/deface';
import { decodeNiftiBuffer, parseNiftiHeader } from '@neurodesk/webapp-components/file-io/nifti';
import { createSha256 } from '@neurodesk/webapp-components/file-io/hash';
import { assertReportClean, buildReport, REPORT_TSV_HEADER } from './audit.js';
import { createLedger, scanResidual } from './ledger.js';
import { datasetFiles, ResidualIdentifierError, selectExportVolumes, seriesOutputs } from './outputs.js';
import { detectCollisions } from './plan.js';
import { createUidMapper, defaultPolicy, harvestSidecar, TECHNICAL_FIELDS } from './scrub.js';
import { createZipSink } from './sinks.js';
import { parseSidecarJson, wrapSidecarEntry } from './sidecar-json.js';
import { hasBurnedInAnnotation, supportsDefacing } from './study.js';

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
  const READERS = { 2: 'getUint8', 4: 'getInt16', 8: 'getInt32', 16: 'getFloat32', 64: 'getFloat64',
    256: 'getInt8', 512: 'getUint16', 768: 'getUint32' };
  const srcStride = source.bitpix / 8;
  const dstStride = output.bitpix / 8;
  const srcReader = READERS[source.datatype];
  const dstReader = READERS[output.datatype];
  const total = h => h.dims.slice(1, h.dims[0] + 1).reduce((a, b) => a * b, 1);
  const valid = (h, data, hStride) => Number.isInteger(hStride) && hStride >= 1
    && h.dims[0] >= 3 && h.dims[0] <= 7 && h.dims.slice(1, h.dims[0] + 1).every(n => n > 0)
    && Number.isInteger(h.voxOffset) && h.voxOffset >= 352 && h.voxOffset + total(h) * hStride <= data.byteLength;
  const spatialUnit = h => (h.xyztUnits & 7) || 2;
  if (!srcReader || !dstReader || !valid(source, before, srcStride) || !valid(output, after, dstStride)
      || spatialUnit(source) !== spatialUnit(output)
      || source.dims.slice(0, source.dims[0] + 1).some((n, i) =>
        !(METHODS[method].robustfov && i >= 1 && i <= 3) && output.dims[i] !== n)) {
    throw new SeriesError('defacing-geometry');
  }
  const sameType = source.bitpix === output.bitpix && source.datatype === output.datatype;
  const inputScaled = source.sclSlope !== 1 || source.sclInter !== 0;
  const outputFloat = output.datatype === 16 || output.datatype === 64;
  // niimath ignores `-odt input` when the input image carries scl_slope/scl_inter scaling
  // (e.g. Philips MRI) and writes float32 with scaling applied. Accept float promotion for
  // scaled inputs; reject unexpected datatype changes under their own reason code.
  if (!sameType && !(inputScaled && outputFloat)) {
    throw new SeriesError('defacing-datatype');
  }
  const [dx, dy, dz] = cropOrigin(source, output);
  const frameVoxels = output.nx * output.ny * output.nz;
  const frames = total(output) / frameVoxels;
  // A removed face is thousands of voxels; a handful of changed ones is a failed run.
  const minChanged = Math.ceil(frameVoxels * 0.0005);
  const sameScaling = sameType && source.sclSlope === output.sclSlope && source.sclInter === output.sclInter;
  const isSrcFloat = source.datatype === 16 || source.datatype === 64;
  const isDstFloat = output.datatype === 16 || output.datatype === 64;
  const isPhysicallyZero = (raw, scaled, slope, inter, maxEps, isFloat) => {
    if (inter === 0) return raw === 0;
    const cancelEps = 2e-6 * (Math.abs(raw * slope) + Math.abs(inter));
    const quantEps = isFloat ? 0 : 0.5 * Math.abs(slope);
    const eps = Math.min(maxEps, Math.max(1e-4, cancelEps + quantEps));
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
        let src = source.voxOffset + index * srcStride;
        for (let x = 0; x < output.nx; x++, src += srcStride, passDest += dstStride) {
          const a = before[srcReader](src, source.littleEndian) * source.sclSlope + source.sclInter;
          const b = after[dstReader](passDest, output.littleEndian) * output.sclSlope + output.sclInter;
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
    const zeroedHist = new Uint32Array(1024);
    const retainedHist = new Uint32Array(1024);
    let zeroedBuf = new Float64Array(Math.min(4096, Math.max(16, frameVoxels)));
    let hasNonIntegerFloat = false;
    let erasedRaw = null;
    let nonConstantErased = false;
    const maxZeroEps = Math.max(1e-4, maxAbs * 0.005);
    const maxDiffEps = Math.max(1e-4, maxAbs * 1e-4);
    const significantFloor = Math.max(1e-4, maxAbs * 0.01);
    let changed = 0;
    let rawChanged = 0;
    let zeroed = 0;
    let retained = 0;
    let unchangedNonZero = 0;
    let affineOutliers = 0;
    const checkSpatial = frameVoxels >= 64 && output.nx >= 4 && output.ny >= 4;
    const sliceSize = output.nx * output.ny;
    let prevSlice = checkSpatial ? new Uint8Array(sliceSize) : null;
    let currSlice = checkSpatial ? new Uint8Array(sliceSize) : null;
    let sameZero = 0;
    let sameRetained = 0;
    let crossEdges = 0;
    const recordEdge = (u, v) => {
      if (v === 0) return;
      if (u === v) {
        if (u === 1) sameZero++;
        else sameRetained++;
      } else {
        crossEdges++;
      }
    };
    const recordRetained = val => {
      retainedHist[binOf(val)]++;
      if (isSrcFloat && !Number.isInteger(val)) hasNonIntegerFloat = true;
    };
    const recordZeroed = val => {
      zeroedHist[binOf(val)]++;
      if (isSrcFloat && !Number.isInteger(val)) hasNonIntegerFloat = true;
      const key = val === 0 ? 0 : val;
      if (zeroed - 1 >= zeroedBuf.length) {
        const next = new Float64Array(Math.min(frameVoxels, zeroedBuf.length * 2));
        next.set(zeroedBuf);
        zeroedBuf = next;
      }
      zeroedBuf[zeroed - 1] = key;
    };
    const frameStartDest = dest;
    for (let z = 0; z < output.nz; z++) {
      for (let y = 0; y < output.ny; y++) {
        const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
        let src = source.voxOffset + index * srcStride;
        const rowOffset = y * output.nx;
        for (let x = 0; x < output.nx; x++, src += srcStride, dest += dstStride) {
          const rawA = before[srcReader](src, source.littleEndian);
          const rawB = after[dstReader](dest, output.littleEndian);
          const a = rawA * source.sclSlope + source.sclInter;
          const b = rawB * output.sclSlope + output.sclInter;
          const finiteA = Number.isFinite(a);
          const finiteB = Number.isFinite(b);
          if (hasAffine && finiteA && finiteB && Math.abs(b - (alpha * a + beta)) > affineEps) affineOutliers++;
          const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps, isDstFloat);
          const outZero = physZeroB || (rawB === 0 && sameScaling);
          if (finiteB && !outZero) retained++;
          let state = 0;
          if (rawA === rawB && sameScaling) {
            if (finiteB && !outZero) {
              unchangedNonZero++;
              state = 2;
              if (finiteA) recordRetained(a);
            }
          } else if (finiteA && finiteB) {
            let isUnchanged = false;
            if (!sameScaling) {
              const rawDiffEps = 2e-6 * (
                Math.abs(a) + Math.abs(b)
                + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)
              );
              const diffEps = Math.max(1e-4, Math.min(maxDiffEps, rawDiffEps));
              isUnchanged = Math.abs(a - b) <= diffEps;
            } else {
              isUnchanged = a === b;
            }
            if (isUnchanged) {
              if (!outZero) {
                unchangedNonZero++;
                state = 2;
                recordRetained(a);
              }
            } else {
              changed++;
              if (!sameScaling || rawA !== rawB) {
                rawChanged++;
                const srcZero = isPhysicallyZero(rawA, a, source.sclSlope, source.sclInter, maxZeroEps, isSrcFloat);
                const droppedToZero = (rawB === 0 && sameScaling) || (physZeroB && Math.abs(b) <= Math.abs(a) * 0.01);
                if (!srcZero && droppedToZero && Math.abs(a) >= significantFloor) {
                  const normRawB = rawB === 0 ? 0 : rawB;
                  if (erasedRaw === null) erasedRaw = normRawB;
                  else if (erasedRaw !== normRawB) nonConstantErased = true;
                  zeroed++;
                  state = 1;
                  recordZeroed(a);
                }
              }
            }
          }
          if (checkSpatial) {
            const pos = rowOffset + x;
            currSlice[pos] = state;
            if (state !== 0) {
              if (x > 0) recordEdge(state, currSlice[pos - 1]);
              if (y > 0) recordEdge(state, currSlice[pos - output.nx]);
              if (z > 0) recordEdge(state, prevSlice[pos]);
            }
          }
        }
      }
      if (checkSpatial) {
        const tmp = prevSlice;
        prevSlice = currSlice;
        currSlice = tmp;
      }
    }
    if (retained === 0) throw new SeriesError('defacing-failed');
    if (nonConstantErased || rawChanged < minChanged || changed < minChanged || zeroed * 2 < changed || unchangedNonZero * 2 < retained
        || (hasAffine && Math.abs(alpha) > 1e-6 && affineOutliers < minChanged)) {
      throw new SeriesError('defacing-unchanged');
    }
    // Validate 3D spatial mask evidence independently of intensity overlap:
    // a genuine spatial defacing mask separates contiguous zeroed and retained regions
    // rather than scattering isolated voxels or interleaving thin intensity-driven sheets.
    if (checkSpatial && zeroed >= 8) {
      const aEdges = 2 * sameZero;
      const bEdges = 2 * sameRetained;
      const p11 = (aEdges + crossEdges) > 0 ? aEdges / (aEdges + crossEdges) : 0;
      const p22 = (bEdges + crossEdges) > 0 ? bEdges / (bEdges + crossEdges) : 0;
      const assortativity = p11 + p22 - 1;
      if (assortativity < 0.35 || p11 < 0.35 || p22 < 0.75) {
        throw new SeriesError('defacing-unchanged');
      }
    }
    const sorted = zeroedBuf.subarray(0, zeroed);
    sorted.sort();
    let uniqueLen = 0;
    for (let i = 0; i < zeroed; i++) {
      if (i === 0 || sorted[i] !== sorted[i - 1]) uniqueLen++;
    }
    const uniqueCounts = new Uint32Array(uniqueLen);
    let u = -1;
    for (let i = 0; i < zeroed; i++) {
      if (i === 0 || sorted[i] !== sorted[u]) {
        u++;
        sorted[u] = sorted[i];
        uniqueCounts[u] = 1;
      } else {
        uniqueCounts[u]++;
      }
    }
    const isContinuousFloat = isSrcFloat && hasNonIntegerFloat && uniqueLen * 2 > zeroed;
    let overlapZeroed = 0;
    if (!isContinuousFloat) {
      if (uniqueLen > 0 && retained > 0) {
        const matched = new Uint8Array(uniqueLen);
        let matchedCount = 0;
        let scanDest = frameStartDest;
        for (let z = 0; z < output.nz && matchedCount < uniqueLen; z++) {
          for (let y = 0; y < output.ny && matchedCount < uniqueLen; y++) {
            const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
            let src = source.voxOffset + index * srcStride;
            for (let x = 0; x < output.nx && matchedCount < uniqueLen; x++, src += srcStride, scanDest += dstStride) {
              const rawA = before[srcReader](src, source.littleEndian);
              const a = rawA * source.sclSlope + source.sclInter;
              if (!Number.isFinite(a)) continue;
              const key = a === 0 ? 0 : a;
              let lo = 0;
              let hi = uniqueLen - 1;
              let found = -1;
              while (lo <= hi) {
                const mid = (lo + hi) >>> 1;
                const v = sorted[mid];
                if (v === key) { found = mid; break; }
                if (v < key) lo = mid + 1;
                else hi = mid - 1;
              }
              if (found < 0 || matched[found]) continue;
              const rawB = after[dstReader](scanDest, output.littleEndian);
              const b = rawB * output.sclSlope + output.sclInter;
              if (!Number.isFinite(b)) continue;
              const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps, isDstFloat);
              const outZero = physZeroB || (rawB === 0 && sameScaling);
              if (outZero) continue;
              if ((rawA === rawB && sameScaling) || (sameScaling && a === b)) {
                matched[found] = 1;
                matchedCount++;
              } else if (!sameScaling) {
                const rawDiffEps = 2e-6 * (
                  Math.abs(a) + Math.abs(b)
                  + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)
                );
                const diffEps = Math.max(1e-4, Math.min(maxDiffEps, rawDiffEps));
                if (Math.abs(a - b) <= diffEps) {
                  matched[found] = 1;
                  matchedCount++;
                }
              }
            }
          }
        }
        for (let i = 0; i < uniqueLen; i++) {
          if (matched[i]) overlapZeroed += uniqueCounts[i];
        }
      }
    } else {
      let binOverlapZeroed = 0;
      for (let i = 0; i < 1024; i++) {
        if (zeroedHist[i] > 0 && retainedHist[i] > 0) binOverlapZeroed += zeroedHist[i];
      }
      if (uniqueLen > 0 && retained > 0) {
        // Scale-invariant rank-order interleaving check: verify that retained intensities lie
        // directly inside the gaps between sorted zeroed intensities, rejecting arbitrary
        // single- or multi-band intensity LUTs regardless of bin width. Repeated intensity
        // plateaus only receive full credit from exact retained matches, never from a gap.
        const exactHit = new Uint8Array(uniqueLen);
        const gapHit = new Uint8Array(uniqueLen + 1);
        let scanDest = frameStartDest;
        for (let z = 0; z < output.nz; z++) {
          for (let y = 0; y < output.ny; y++) {
            const index = dx + source.nx * (dy + y + source.ny * (dz + z + source.nz * frame));
            let src = source.voxOffset + index * srcStride;
            for (let x = 0; x < output.nx; x++, src += srcStride, scanDest += dstStride) {
              const rawA = before[srcReader](src, source.littleEndian);
              const a = rawA * source.sclSlope + source.sclInter;
              if (!Number.isFinite(a)) continue;
              const rawB = after[dstReader](scanDest, output.littleEndian);
              const b = rawB * output.sclSlope + output.sclInter;
              if (!Number.isFinite(b)) continue;
              const physZeroB = isPhysicallyZero(rawB, b, output.sclSlope, output.sclInter, maxZeroEps, isDstFloat);
              const outZero = physZeroB || (rawB === 0 && sameScaling);
              if (outZero) continue;
              const sameVal = (rawA === rawB && sameScaling) || (sameScaling && a === b)
                || (!sameScaling && Math.abs(a - b) <= Math.max(1e-4, Math.min(maxDiffEps, 2e-6 * (
                  Math.abs(a) + Math.abs(b) + Math.abs(rawA * source.sclSlope) + Math.abs(source.sclInter)
                ))));
              if (!sameVal) continue;
              const key = a === 0 ? 0 : a;
              let lo = 0;
              let hi = uniqueLen;
              while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (sorted[mid] < key) lo = mid + 1;
                else hi = mid;
              }
              if (lo < uniqueLen && sorted[lo] === key) exactHit[lo] = 1;
              else gapHit[lo] = 1;
            }
          }
        }
        let interleavedZeroed = 0;
        let interleavedUnique = 0;
        for (let i = 0; i < uniqueLen; i++) {
          if (exactHit[i]) {
            interleavedZeroed += uniqueCounts[i];
            interleavedUnique++;
          } else if ((i > 0 && gapHit[i]) || (i + 1 < uniqueLen && gapHit[i + 1])) {
            interleavedZeroed += 1;
            interleavedUnique++;
          }
        }
        if (interleavedUnique * 2 < uniqueLen) throw new SeriesError('defacing-unchanged');
        overlapZeroed = Math.min(binOverlapZeroed, interleavedZeroed);
      } else {
        overlapZeroed = binOverlapZeroed;
      }
    }
    if (overlapZeroed * 2 < changed) {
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
  if (!supportsDefacing(item.series)) throw new SeriesError('defacing-failed');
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
    if (item.series.isBurnedIn || item.series.incompleteHeader || item.series.isUnsupportedModality) throw new SeriesError('unsafe-source');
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
        const manufacturer = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            && typeof parsed.Manufacturer === 'string' && TECHNICAL_FIELDS.Manufacturer(parsed.Manufacturer)
          ? parsed.Manufacturer.trim().toLowerCase()
          : '';
        for (const entry of rawEntries) {
          const wrapped = wrapSidecarEntry(entry);
          harvestSidecar(wrapped, options.ledger, { allowPatientIdAsCode: options.allowPatientIdAsCode, manufacturer });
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
    stage = 'invalid-sidecar';
    const { volumes: exportVolumes, notes: exportNotes } = selectExportVolumes(volumes, item.series.modality);
    const files = [];
    const keptDatesByPath = new Map();
    const rawGradientsByPath = new Map();
    const defacedFlags = [];
    const audit = { removedFields: [], keptExemptFields: [], keptFreeTextTokens: [] };
    for (const original of exportVolumes) {
      signal?.throwIfAborted();
      stage = 'defacing-failed';
      const final = await defaceVolume(original, item, driver, options);
      stage = 'invalid-sidecar';
      const result = await interruptible(seriesOutputs(item, final, options), signal);
      defacedFlags.push(final.defaced);
      files.push(...result.files);
      for (const raw of result.rawGradientFiles ?? []) rawGradientsByPath.set(raw.path, raw.text);
      const scanDates = result.sidecar.AcquisitionDateTime
        ? { ...result.keptDates, AcquisitionDateTime: result.sidecar.AcquisitionDateTime }
        : result.keptDates;
      for (const file of result.files) keptDatesByPath.set(file.path, scanDates);
      for (const key of Object.keys(audit)) audit[key].push(...result[key]);
    }
    const defaced = exportVolumes.length > 0 && defacedFlags.every(Boolean);
    return { files, keptDatesByPath, rawGradientsByPath, ...audit, notes: exportNotes, defaced };
  } catch (error) {
    if (error instanceof SeriesError || error instanceof ResidualIdentifierError || error?.name === 'AbortError') throw error;
    if (error?.code === 'UNEQUAL_SLICE_SPACING') throw new SeriesError('unequal-slice-spacing');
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
  async function write(files, keptDatesByPath = null, rawGradientsByPath = null) {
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
          rawText: rawGradientsByPath?.get(file.path) ?? null,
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
      if (error instanceof ResidualIdentifierError && error.fields?.length) row.residualFields = error.fields;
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
      if (processed.notes?.length) row.notes = processed.notes;
      await write(processed.files, processed.keptDatesByPath, processed.rawGradientsByPath);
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
      if (rec.rawText != null && scanResidual({ path: rec.path, text: rec.rawText }, ledger, { policy, keptDates: rec.keptDates }).length) {
        throw new ResidualIdentifierError();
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
