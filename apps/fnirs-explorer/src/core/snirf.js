// SNIRF v1.0 / v1.1 HDF5 reader using h5wasm ESM in-memory filesystem.
// Works identically in Node.js (offline tests) and browser Web Workers with zero disk I/O.
// Privacy invariant: strictly reads only LengthUnit and TimeUnit from metaDataTags;
// SubjectID, DateOfBirth, sex, MeasurementDate, MeasurementTime, and arbitrary tags are never exposed.

import h5wasm from "h5wasm";

export const MAX_INFLATED_BYTES = 128 * 1024 * 1024;
export const MAX_SAMPLES_TOTAL = 32_000_000;
export const MIN_PLAUSIBLE_DIST_M = 0.005;
export const MAX_PLAUSIBLE_DIST_M = 0.1;

let h5ReadyPromise = null;
let vfileCounter = 0;

export async function getH5Wasm() {
  if (!h5ReadyPromise) {
    h5ReadyPromise = h5wasm.ready;
  }
  return h5ReadyPromise;
}

export function isGzipBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function isHdf5Bytes(bytes) {
  return (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x48 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

export async function maybeGunzipBytes(inputBytes, maxBytes = MAX_INFLATED_BYTES) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (!isGzipBytes(bytes)) {
    if (bytes.byteLength > maxBytes) {
      throw new Error(`SNIRF file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    return bytes;
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("Gzip decompression is unavailable in this runtime.");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Decompressed SNIRF exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      }
      chunks.push(value);
    }
    await writePromise;
  } catch (err) {
    writePromise.catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toSafeInt(raw, label) {
  let v = raw;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    if (v.length === 0) return null;
    v = v[0];
  }
  if (typeof v === "bigint") {
    if (v < BigInt(Number.MIN_SAFE_INTEGER) || v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`SNIRF integer field ${label} overflows JS safe integer range.`);
    }
    return Number(v);
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Math.floor(v) !== v) {
      throw new Error(`SNIRF integer field ${label} is not a finite integer (${v}).`);
    }
    return v;
  }
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  throw new Error(`SNIRF integer field ${label} has unsupported value.`);
}

function toSafeFloat(raw) {
  let v = raw;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    if (v.length === 0) return NaN;
    v = v[0];
  }
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return NaN;
    return Number(trimmed);
  }
  return NaN;
}

function decodeStringScalar(raw) {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.replace(/\0+$/g, "").trim();
  if (raw instanceof Uint8Array) {
    return new TextDecoder("utf-8", { fatal: false }).decode(raw).replace(/\0+$/g, "").trim();
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return "";
    if (typeof raw[0] === "number") {
      return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(raw)).replace(/\0+$/g, "").trim();
    }
    return decodeStringScalar(raw[0]);
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.length === 0) return "";
    return String(raw[0]).replace(/\0+$/g, "").trim();
  }
  return String(raw).replace(/\0+$/g, "").trim();
}

function decodeStringList(raw) {
  if (raw == null) return [];
  if (typeof raw === "string") return [raw.replace(/\0+$/g, "").trim()];
  if (raw instanceof Uint8Array) {
    return [new TextDecoder("utf-8", { fatal: false }).decode(raw).replace(/\0+$/g, "").trim()];
  }
  if (Array.isArray(raw)) {
    if (raw.length > 0 && typeof raw[0] === "number") {
      return [decodeStringScalar(raw)];
    }
    return raw.map((item) => decodeStringScalar(item));
  }
  return [decodeStringScalar(raw)];
}

function toFlatFloat64(raw) {
  if (raw instanceof Float64Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    const out = new Float64Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = Number(raw[i]);
    return out;
  }
  if (Array.isArray(raw)) {
    const flat = raw.flat(Infinity);
    const out = new Float64Array(flat.length);
    for (let i = 0; i < flat.length; i += 1) out[i] = Number(flat[i]);
    return out;
  }
  if (typeof raw === "number" || typeof raw === "bigint") {
    return new Float64Array([Number(raw)]);
  }
  return new Float64Array(0);
}

function getChild(group, name) {
  try {
    const keys = typeof group.keys === "function" ? group.keys() : [];
    if (!keys.includes(name)) return null;
    return group.get(name);
  } catch {
    return null;
  }
}

function readDatasetScalarString(group, name) {
  const ds = getChild(group, name);
  if (!ds || ds.type !== "Dataset") return null;
  return decodeStringScalar(ds.value);
}

function readDatasetMatrix(group, name) {
  const ds = getChild(group, name);
  if (!ds || ds.type !== "Dataset") return null;
  const shape = Array.isArray(ds.shape) ? ds.shape.map((s) => Number(s)) : [];
  const total = shape.reduce((acc, dim) => acc * dim, 1);
  if (total === 0) return { shape, data: new Float64Array(0) };
  if (total > MAX_SAMPLES_TOTAL) {
    throw new Error(`SNIRF dataset '${name}' has ${total} elements, exceeding the ${MAX_SAMPLES_TOTAL} working-set limit.`);
  }
  return { shape, data: toFlatFloat64(ds.value) };
}

function parseLengthUnit(rawUnit, overrideUnit, warnings) {
  const normalizedOverride = typeof overrideUnit === "string" ? overrideUnit.trim().toLowerCase() : "auto";
  if (normalizedOverride && normalizedOverride !== "auto") {
    if (normalizedOverride === "m") return { unit: "m", scaleToM: 1, overridden: true };
    if (normalizedOverride === "cm") return { unit: "cm", scaleToM: 0.01, overridden: true };
    if (normalizedOverride === "mm") return { unit: "mm", scaleToM: 0.001, overridden: true };
    throw new Error(`Unsupported lengthUnit override '${overrideUnit}'. Expected auto, m, cm, or mm.`);
  }
  const u = (rawUnit ?? "").trim().toLowerCase();
  if (u === "m" || u === "meter" || u === "meters" || u === "metre" || u === "metres") {
    return { unit: "m", scaleToM: 1, overridden: false };
  }
  if (u === "cm" || u === "centimeter" || u === "centimeters") {
    return { unit: "cm", scaleToM: 0.01, overridden: false };
  }
  if (u === "mm" || u === "millimeter" || u === "millimeters") {
    return { unit: "mm", scaleToM: 0.001, overridden: false };
  }
  warnings.push(
    rawUnit
      ? "Unrecognized SNIRF LengthUnit; assuming meters (m)."
      : "SNIRF LengthUnit is missing; assuming meters (m)."
  );
  return { unit: "m", scaleToM: 1, overridden: false };
}

function parseTimeUnit(rawUnit, warnings) {
  const u = (rawUnit ?? "").trim().toLowerCase();
  if (u === "s" || u === "sec" || u === "second" || u === "seconds") return 1;
  if (u === "ms" || u === "msec" || u === "millisecond" || u === "milliseconds") return 1e-3;
  warnings.push(
    rawUnit
      ? "Unrecognized SNIRF TimeUnit; assuming seconds (s)."
      : "SNIRF TimeUnit is missing; assuming seconds (s)."
  );
  return 1;
}

function numericSuffix(key, prefix) {
  const m = new RegExp(`^${prefix}(\\d+)$`).exec(key);
  return m ? Number(m[1]) : null;
}

function readMeasurementListEntries(dataGroup, nMeas) {
  const keys = dataGroup.keys();
  // Standard SNIRF measurementList1..N groups
  const numbered = [];
  for (const key of keys) {
    const idx = numericSuffix(key, "measurementList");
    if (idx !== null) numbered.push({ key, idx });
  }
  if (numbered.length > 0) {
    numbered.sort((a, b) => a.idx - b.idx);
    if (numbered.length !== nMeas) {
      throw new Error(
        `SNIRF measurementList count (${numbered.length}) does not match dataTimeSeries columns (${nMeas}).`
      );
    }
    return numbered.map(({ key }, col) => {
      const ml = dataGroup.get(key);
      const readInt = (field, fallback = null) => {
        const child = getChild(ml, field);
        if (!child || child.type !== "Dataset") return fallback;
        return toSafeInt(child.value, `${key}/${field}`);
      };
      const readFloat = (field) => {
        const child = getChild(ml, field);
        if (!child || child.type !== "Dataset") return NaN;
        return toSafeFloat(child.value);
      };
      return {
        columnIndex: col,
        sourceIndex: readInt("sourceIndex"),
        detectorIndex: readInt("detectorIndex"),
        wavelengthIndex: readInt("wavelengthIndex"),
        wavelengthActual: readFloat("wavelengthActual"),
        dataType: readInt("dataType"),
        dataTypeIndex: readInt("dataTypeIndex", 1),
        sourceModuleIndex: readInt("sourceModuleIndex", 0),
        detectorModuleIndex: readInt("detectorModuleIndex", 0),
      };
    });
  }
  // Optional SNIRF v1.1 compound/array measurementLists group
  const mlGroup = getChild(dataGroup, "measurementLists");
  if (mlGroup && mlGroup.type === "Group") {
    const readCol = (field) => {
      const ds = getChild(mlGroup, field);
      if (!ds || ds.type !== "Dataset") return null;
      const val = ds.value;
      return Array.isArray(val) || ArrayBuffer.isView(val) ? Array.from(val) : [val];
    };
    const srcArr = readCol("sourceIndex");
    const detArr = readCol("detectorIndex");
    const wlArr = readCol("wavelengthIndex");
    const dtArr = readCol("dataType");
    if (!srcArr || !detArr || !wlArr || !dtArr || srcArr.length !== nMeas) {
      throw new Error("SNIRF measurementLists group is incomplete or mismatches dataTimeSeries columns.");
    }
    const wlActualArr = readCol("wavelengthActual");
    const srcModArr = readCol("sourceModuleIndex");
    const detModArr = readCol("detectorModuleIndex");
    const entries = [];
    for (let col = 0; col < nMeas; col += 1) {
      entries.push({
        columnIndex: col,
        sourceIndex: toSafeInt(srcArr[col], `measurementLists/sourceIndex[${col}]`),
        detectorIndex: toSafeInt(detArr[col], `measurementLists/detectorIndex[${col}]`),
        wavelengthIndex: toSafeInt(wlArr[col], `measurementLists/wavelengthIndex[${col}]`),
        wavelengthActual: wlActualArr ? toSafeFloat(wlActualArr[col]) : NaN,
        dataType: toSafeInt(dtArr[col], `measurementLists/dataType[${col}]`),
        dataTypeIndex: 1,
        sourceModuleIndex: srcModArr ? toSafeInt(srcModArr[col], `sourceModuleIndex[${col}]`) : 0,
        detectorModuleIndex: detModArr ? toSafeInt(detModArr[col], `detectorModuleIndex[${col}]`) : 0,
      });
    }
    return entries;
  }
  throw new Error("SNIRF data block is missing measurementList entries.");
}

function extractPositions(probeGroup, name3d, name2d, scaleToM) {
  const m3 = readDatasetMatrix(probeGroup, name3d);
  if (m3 && m3.shape.length === 2 && m3.shape[0] > 0 && m3.shape[1] >= 3) {
    const n = m3.shape[0];
    const cols = m3.shape[1];
    const positions = [];
    let hasNonZeroZ = false;
    for (let i = 0; i < n; i += 1) {
      const x = m3.data[i * cols] * scaleToM;
      const y = m3.data[i * cols + 1] * scaleToM;
      const z = m3.data[i * cols + 2] * scaleToM;
      if (Math.abs(z) > 1e-9) hasNonZeroZ = true;
      positions.push([x, y, z]);
    }
    return { positions, is3D: true, hasNonZeroZ };
  }
  const m2 = readDatasetMatrix(probeGroup, name2d);
  if (m2 && m2.shape.length === 2 && m2.shape[0] > 0 && m2.shape[1] >= 2) {
    const n = m2.shape[0];
    const cols = m2.shape[1];
    const positions = [];
    for (let i = 0; i < n; i += 1) {
      const x = m2.data[i * cols] * scaleToM;
      const y = m2.data[i * cols + 1] * scaleToM;
      const z = cols >= 3 ? m2.data[i * cols + 2] * scaleToM : 0;
      positions.push([x, y, z]);
    }
    return { positions, is3D: false, hasNonZeroZ: false };
  }
  throw new Error(`SNIRF probe is missing ${name3d} and ${name2d} optode coordinates.`);
}

function readLandmarks(probeGroup, scaleToM) {
  const m3 = readDatasetMatrix(probeGroup, "landmarkPos3D");
  if (!m3 || m3.shape.length !== 2 || m3.shape[0] === 0 || m3.shape[1] < 3) {
    return [];
  }
  const labelsDs = getChild(probeGroup, "landmarkLabels");
  const labels = labelsDs && labelsDs.type === "Dataset" ? decodeStringList(labelsDs.value) : [];
  const n = m3.shape[0];
  const cols = m3.shape[1];
  const landmarks = [];
  for (let i = 0; i < n; i += 1) {
    const x = m3.data[i * cols] * scaleToM;
    const y = m3.data[i * cols + 1] * scaleToM;
    const z = m3.data[i * cols + 2] * scaleToM;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    let label = "";
    if (cols >= 4 && labels.length > 0) {
      const labelIdx = Math.round(m3.data[i * cols + 3]) - 1;
      if (labelIdx >= 0 && labelIdx < labels.length) label = labels[labelIdx];
    } else if (i < labels.length) {
      label = labels[i];
    }
    landmarks.push({ label, pos: [x, y, z] });
  }
  return landmarks;
}

function readStimuli(nirsGroup, warnings) {
  const keys = nirsGroup.keys();
  const stimKeys = [];
  for (const key of keys) {
    const idx = numericSuffix(key, "stim");
    if (idx !== null) stimKeys.push({ key, idx });
  }
  stimKeys.sort((a, b) => a.idx - b.idx || a.key.localeCompare(b.key));
  const seenSignatures = new Set();
  const events = [];
  let duplicateGroupsSkipped = 0;

  for (const { key } of stimKeys) {
    const sg = nirsGroup.get(key);
    if (!sg || sg.type !== "Group") continue;
    const name = readDatasetScalarString(sg, "name") || key;
    const mat = readDatasetMatrix(sg, "data");
    if (!mat || mat.data.length === 0) continue;

    let nRows = 0;
    let nCols = 0;
    if (mat.shape.length === 2) {
      nRows = mat.shape[0];
      nCols = mat.shape[1];
    } else if (mat.shape.length === 1 && mat.shape[0] >= 3) {
      nRows = 1;
      nCols = mat.shape[0];
    } else {
      continue;
    }
    if (nCols < 3) continue;

    const rows = [];
    for (let r = 0; r < nRows; r += 1) {
      const onsetSec = mat.data[r * nCols];
      const durationSec = mat.data[r * nCols + 1];
      const amplitude = mat.data[r * nCols + 2];
      if (!Number.isFinite(onsetSec) || !Number.isFinite(durationSec) || !Number.isFinite(amplitude)) {
        continue;
      }
      rows.push({ condition: name, onsetSec, durationSec, amplitude });
    }
    if (rows.length === 0) continue;

    // Deduplicate Homer3 zero-padded duplicates (e.g. stim01 == stim1 with identical name & rows)
    const sig = `${name}|${rows.map((r) => `${r.onsetSec},${r.durationSec},${r.amplitude}`).join(";")}`;
    if (seenSignatures.has(sig)) {
      duplicateGroupsSkipped += 1;
      continue;
    }
    seenSignatures.add(sig);
    for (const row of rows) events.push(row);
  }

  if (duplicateGroupsSkipped > 0) {
    warnings.push(`Deduplicated ${duplicateGroupsSkipped} identical SNIRF stimulus group(s).`);
  }
  events.sort((a, b) => a.onsetSec - b.onsetSec || a.condition.localeCompare(b.condition));
  return events;
}

export async function parseSnirf(inputBytes, { lengthUnit = "auto" } = {}) {
  const rawBytes = await maybeGunzipBytes(inputBytes);
  if (!isHdf5Bytes(rawBytes)) {
    throw new Error("Input file is not a valid HDF5 / SNIRF container.");
  }

  const mod = await getH5Wasm();
  const vpath = `/snirf_mem_${++vfileCounter}_${Date.now()}.snirf`;
  mod.FS.writeFile(vpath, rawBytes);
  let file = null;
  const warnings = [];

  try {
    file = new h5wasm.File(vpath, "r");
    const rootKeys = file.keys();
    const nirsKeys = rootKeys.filter((k) => /^nirs\d*$/.test(k)).sort();
    if (nirsKeys.length === 0) {
      throw new Error("SNIRF file does not contain a /nirs group.");
    }
    const selectedNirsKey = nirsKeys.includes("nirs") ? "nirs" : nirsKeys[0];
    if (nirsKeys.length > 1) {
      warnings.push(`Multiple /nirs blocks found (${nirsKeys.join(", ")}); analyzing '${selectedNirsKey}'.`);
    }
    const formatVersion = readDatasetScalarString(file, "formatVersion") || "1.0";
    const nirsGroup = file.get(selectedNirsKey);

    // Privacy invariant: only read unit metadata from metaDataTags
    const metaGroup = getChild(nirsGroup, "metaDataTags");
    const rawLengthUnit = metaGroup ? readDatasetScalarString(metaGroup, "LengthUnit") : null;
    const rawTimeUnit = metaGroup ? readDatasetScalarString(metaGroup, "TimeUnit") : null;
    const { unit: resolvedLengthUnit, scaleToM, overridden: lengthUnitOverridden } = parseLengthUnit(
      rawLengthUnit,
      lengthUnit,
      warnings
    );
    const timeScaleToSec = parseTimeUnit(rawTimeUnit, warnings);

    const dataKeys = nirsGroup
      .keys()
      .filter((k) => /^data\d+$/.test(k))
      .sort((a, b) => numericSuffix(a, "data") - numericSuffix(b, "data"));
    if (dataKeys.length === 0) {
      throw new Error("SNIRF /nirs group does not contain a data1 block.");
    }
    const selectedDataKey = dataKeys[0];
    if (dataKeys.length > 1) {
      warnings.push(`Multiple data blocks found (${dataKeys.join(", ")}); analyzing '${selectedDataKey}'.`);
    }
    const dataGroup = nirsGroup.get(selectedDataKey);

    // Check logical shape of dataTimeSeries BEFORE materializing array
    const tsDs = getChild(dataGroup, "dataTimeSeries");
    if (!tsDs || tsDs.type !== "Dataset") {
      throw new Error("SNIRF data block is missing dataTimeSeries.");
    }
    const tsShape = Array.isArray(tsDs.shape) ? tsDs.shape.map((s) => Number(s)) : [];
    if (tsShape.length !== 2 || tsShape[0] < 4 || tsShape[1] < 2) {
      throw new Error(`SNIRF dataTimeSeries must be 2D [samples >= 4, channels >= 2]; got [${tsShape.join(", ")}].`);
    }
    const [nSamples, nMeas] = tsShape;
    if (nSamples * nMeas > MAX_SAMPLES_TOTAL) {
      throw new Error(
        `SNIRF recording (${nSamples} x ${nMeas} = ${nSamples * nMeas} samples) exceeds the ${MAX_SAMPLES_TOTAL} working-set cap.`
      );
    }
    const tsFlat = toFlatFloat64(tsDs.value);
    if (tsFlat.length !== nSamples * nMeas) {
      throw new Error(`SNIRF dataTimeSeries element count mismatch (${tsFlat.length} vs ${nSamples * nMeas}).`);
    }

    // Read time vector (supports full 1D timestamps or SNIRF v1.1 2-element [t0, dt] descriptor)
    const timeDs = getChild(dataGroup, "time");
    if (!timeDs || timeDs.type !== "Dataset") {
      throw new Error("SNIRF data block is missing time vector.");
    }
    const timeRaw = toFlatFloat64(timeDs.value);
    let timeSec;
    if (timeRaw.length === 2 && nSamples > 2) {
      const t0 = timeRaw[0] * timeScaleToSec;
      const dt = timeRaw[1] * timeScaleToSec;
      if (!Number.isFinite(t0) || !Number.isFinite(dt) || dt <= 0) {
        throw new Error("SNIRF uniform time descriptor [t0, dt] is invalid.");
      }
      timeSec = new Float64Array(nSamples);
      for (let i = 0; i < nSamples; i += 1) timeSec[i] = t0 + i * dt;
    } else if (timeRaw.length === nSamples) {
      timeSec = new Float64Array(nSamples);
      for (let i = 0; i < nSamples; i += 1) {
        const tv = timeRaw[i] * timeScaleToSec;
        if (!Number.isFinite(tv)) throw new Error("SNIRF time vector contains non-finite timestamps.");
        timeSec[i] = tv;
      }
    } else {
      throw new Error(`SNIRF time length (${timeRaw.length}) does not match dataTimeSeries samples (${nSamples}).`);
    }

    // Validate monotonic uniform sampling
    const dts = new Float64Array(nSamples - 1);
    for (let i = 0; i < nSamples - 1; i += 1) {
      const d = timeSec[i + 1] - timeSec[i];
      if (!Number.isFinite(d) || d <= 0) {
        throw new Error(`SNIRF time vector is not strictly increasing at sample ${i + 1}.`);
      }
      dts[i] = d;
    }
    const sortedDts = Float64Array.from(dts).sort();
    const mid = Math.floor(sortedDts.length / 2);
    const dtMed = sortedDts.length % 2 === 1 ? sortedDts[mid] : 0.5 * (sortedDts[mid - 1] + sortedDts[mid]);
    let maxRelJitter = 0;
    for (let i = 0; i < dts.length; i += 1) {
      const rel = Math.abs(dts[i] - dtMed) / dtMed;
      if (rel > maxRelJitter) maxRelJitter = rel;
    }
    if (maxRelJitter > 0.05) {
      throw new Error(
        `SNIRF recording has non-uniform sampling gaps (max step deviation ${(maxRelJitter * 100).toFixed(1)}% > 5%); uniform-rate filtering is not supported on discontinuous series.`
      );
    }
    // Exact MNE-Python sfreq convention: (N - 1) / (t[N - 1] - t[0])
    const sfreq = (nSamples - 1) / (timeSec[nSamples - 1] - timeSec[0]);

    // Read measurementList entries & validate CW amplitude (dataType = 1)
    const measurements = readMeasurementListEntries(dataGroup, nMeas);
    const nonCw = measurements.filter((m) => m.dataType !== 1);
    if (nonCw.length === measurements.length) {
      const types = [...new Set(nonCw.map((m) => m.dataType))].join(", ");
      throw new Error(
        `Unsupported SNIRF dataType (${types}). fNIRS Explorer requires continuous-wave amplitude intensity (dataType = 1).`
      );
    }
    if (nonCw.length > 0) {
      warnings.push(`Ignored ${nonCw.length} non-CW measurement(s) (dataType != 1).`);
    }
    const cwMeasurements = measurements.filter((m) => m.dataType === 1);
    const moduleIndices = new Set(
      cwMeasurements.flatMap((m) => [m.sourceModuleIndex || 0, m.detectorModuleIndex || 0]).filter((v) => v > 1)
    );
    if (moduleIndices.size > 0) {
      throw new Error("Module-local optode indexing (sourceModuleIndex/detectorModuleIndex > 1) is not supported.");
    }

    // Read probe metadata
    const probeGroup = getChild(nirsGroup, "probe");
    if (!probeGroup || probeGroup.type !== "Group") {
      throw new Error("SNIRF /nirs group is missing /probe.");
    }
    const wlDs = getChild(probeGroup, "wavelengths");
    if (!wlDs || wlDs.type !== "Dataset") {
      throw new Error("SNIRF /probe is missing wavelengths.");
    }
    const wavelengthsNm = Array.from(toFlatFloat64(wlDs.value));
    if (wavelengthsNm.length < 2 || wavelengthsNm.some((w) => !Number.isFinite(w) || w <= 0)) {
      throw new Error("SNIRF /probe/wavelengths must contain at least 2 positive wavelengths in nm.");
    }

    const srcGeom = extractPositions(probeGroup, "sourcePos3D", "sourcePos2D", scaleToM);
    const detGeom = extractPositions(probeGroup, "detectorPos3D", "detectorPos2D", scaleToM);
    const is3D = srcGeom.is3D && detGeom.is3D && (srcGeom.hasNonZeroZ || detGeom.hasNonZeroZ);
    const srcLabelsDs = getChild(probeGroup, "sourceLabels");
    const detLabelsDs = getChild(probeGroup, "detectorLabels");
    const sourceLabels =
      srcLabelsDs && srcLabelsDs.type === "Dataset"
        ? decodeStringList(srcLabelsDs.value)
        : srcGeom.positions.map((_, i) => `S${i + 1}`);
    const detectorLabels =
      detLabelsDs && detLabelsDs.type === "Dataset"
        ? decodeStringList(detLabelsDs.value)
        : detGeom.positions.map((_, i) => `D${i + 1}`);
    const landmarks = readLandmarks(probeGroup, scaleToM);

    // Group CW measurements into (sourceIndex, detectorIndex) wavelength pairs
    const pairMap = new Map();
    const pairOrder = [];
    for (const m of cwMeasurements) {
      if (m.sourceIndex < 1 || m.sourceIndex > srcGeom.positions.length) {
        throw new Error(`SNIRF sourceIndex ${m.sourceIndex} out of bounds (1..${srcGeom.positions.length}).`);
      }
      if (m.detectorIndex < 1 || m.detectorIndex > detGeom.positions.length) {
        throw new Error(`SNIRF detectorIndex ${m.detectorIndex} out of bounds (1..${detGeom.positions.length}).`);
      }
      if (m.wavelengthIndex < 1 || m.wavelengthIndex > wavelengthsNm.length) {
        throw new Error(`SNIRF wavelengthIndex ${m.wavelengthIndex} out of bounds (1..${wavelengthsNm.length}).`);
      }
      const key = `${m.sourceIndex}_${m.detectorIndex}`;
      if (!pairMap.has(key)) {
        pairMap.set(key, []);
        pairOrder.push(key);
      }
      pairMap.get(key).push(m);
    }

    // Transpose columns into channel-major Float64Arrays for fast signal processing
    const pairs = [];
    let skippedUnpaired = 0;
    let multiWlWarned = false;
    for (const key of pairOrder) {
      const items = pairMap.get(key);
      // Resolve wavelength (prefer positive finite wavelengthActual; ignore 0.0 / non-positive)
      const enriched = items.map((m) => {
        const nominalNm = wavelengthsNm[m.wavelengthIndex - 1];
        const actualNm = Number.isFinite(m.wavelengthActual) && m.wavelengthActual > 0 ? m.wavelengthActual : nominalNm;
        return { ...m, nominalNm, actualNm };
      });
      // Deduplicate by wavelengthIndex if needed, require at least 2 distinct wavelengths
      const byWl = new Map();
      for (const item of enriched) {
        if (!byWl.has(item.wavelengthIndex)) byWl.set(item.wavelengthIndex, item);
      }
      const distinct = Array.from(byWl.values()).sort((a, b) => a.actualNm - b.actualNm);
      if (distinct.length < 2 || distinct[0].actualNm === distinct[distinct.length - 1].actualNm) {
        skippedUnpaired += 1;
        continue;
      }
      let ch1 = distinct[0];
      let ch2 = distinct[1];
      if (distinct.length > 2) {
        // Choose the widest pair bracketing the ~800 nm Hb/HbO2 isosbestic point (else widest available span)
        const belowIso = distinct.filter((d) => d.actualNm < 800);
        const aboveIso = distinct.filter((d) => d.actualNm > 800);
        if (belowIso.length > 0 && aboveIso.length > 0) {
          ch1 = belowIso[0];
          ch2 = aboveIso[aboveIso.length - 1];
        } else {
          ch1 = distinct[0];
          ch2 = distinct[distinct.length - 1];
        }
        if (!multiWlWarned) {
          multiWlWarned = true;
          warnings.push(
            `Detected ${distinct.length} wavelengths (${distinct.map((d) => d.actualNm).join("/")} nm); selected ${ch1.actualNm} nm and ${ch2.actualNm} nm for dual-wavelength MBLL.`
          );
        }
      }
      const srcIdx0 = ch1.sourceIndex - 1;
      const detIdx0 = ch1.detectorIndex - 1;
      const srcPos = srcGeom.positions[srcIdx0];
      const detPos = detGeom.positions[detIdx0];
      const dx = srcPos[0] - detPos[0];
      const dy = srcPos[1] - detPos[1];
      const dz = srcPos[2] - detPos[2];
      const distanceM = Math.hypot(dx, dy, dz);
      const midpoint = [0.5 * (srcPos[0] + detPos[0]), 0.5 * (srcPos[1] + detPos[1]), 0.5 * (srcPos[2] + detPos[2])];
      const sLab = sourceLabels[srcIdx0] || `S${ch1.sourceIndex}`;
      const dLab = detectorLabels[detIdx0] || `D${ch1.detectorIndex}`;

      const raw1 = new Float64Array(nSamples);
      const raw2 = new Float64Array(nSamples);
      const c1 = ch1.columnIndex;
      const c2 = ch2.columnIndex;
      for (let t = 0; t < nSamples; t += 1) {
        const rowOff = t * nMeas;
        raw1[t] = tsFlat[rowOff + c1];
        raw2[t] = tsFlat[rowOff + c2];
      }

      pairs.push({
        id: `${sLab}_${dLab}`,
        sourceIndex: ch1.sourceIndex,
        detectorIndex: ch1.detectorIndex,
        sourceLabel: sLab,
        detectorLabel: dLab,
        sourcePos: srcPos,
        detectorPos: detPos,
        midpoint,
        distanceM,
        distanceMm: distanceM * 1000,
        wavelengthsNm: [ch1.actualNm, ch2.actualNm],
        nominalWavelengthsNm: [ch1.nominalNm, ch2.nominalNm],
        wavelengthIndices: [ch1.wavelengthIndex, ch2.wavelengthIndex],
        columnIndices: [c1, c2],
        raw: [raw1, raw2],
      });
    }

    if (skippedUnpaired > 0) {
      warnings.push(`Skipped ${skippedUnpaired} unpaired or single-wavelength measurement group(s).`);
    }
    if (pairs.length === 0) {
      throw new Error("SNIRF recording contains no valid dual-wavelength source-detector pairs.");
    }

    // Physical separation plausibility check
    const distList = pairs.map((p) => p.distanceM).sort((a, b) => a - b);
    const dMid = Math.floor(distList.length / 2);
    const medianDistanceM =
      distList.length % 2 === 1 ? distList[dMid] : 0.5 * (distList[dMid - 1] + distList[dMid]);
    const hasNonPositiveDist = pairs.some((p) => !Number.isFinite(p.distanceM) || p.distanceM <= 0);
    const distancePlausible =
      !hasNonPositiveDist && medianDistanceM >= MIN_PLAUSIBLE_DIST_M && medianDistanceM <= MAX_PLAUSIBLE_DIST_M;

    let geometryTrusted = distancePlausible && is3D;
    if (!is3D && !lengthUnitOverridden) {
      warnings.push(
        "Probe provides only 2D flattened coordinates without 3D scalp positions; physical separation is unverified for quantitative MBLL unless lengthUnit is explicitly confirmed."
      );
    } else if (!is3D && lengthUnitOverridden && distancePlausible) {
      geometryTrusted = true;
      warnings.push("Using explicitly confirmed lengthUnit on 2D probe coordinates.");
    }
    if (!distancePlausible) {
      warnings.push(
        `Source-detector separations (median ${(medianDistanceM * 1000).toFixed(2)} mm under LengthUnit='${resolvedLengthUnit}') fall outside plausible physical bounds [5, 100] mm; quantitative hemoglobin conversion is withheld until geometry units are corrected.`
      );
    }

    const events = readStimuli(nirsGroup, warnings);

    return {
      formatVersion,
      nirsBlock: selectedNirsKey,
      dataBlock: selectedDataKey,
      nSamples,
      nMeasurements: nMeas,
      sfreq,
      durationSec: timeSec[nSamples - 1] - timeSec[0],
      timeSec,
      lengthUnit: resolvedLengthUnit,
      lengthUnitOverridden,
      is3D,
      geometryTrusted,
      medianDistanceMm: medianDistanceM * 1000,
      wavelengthsNm,
      sources: srcGeom.positions.map((pos, i) => ({ index: i + 1, label: sourceLabels[i] || `S${i + 1}`, pos })),
      detectors: detGeom.positions.map((pos, i) => ({ index: i + 1, label: detectorLabels[i] || `D${i + 1}`, pos })),
      landmarks,
      pairs,
      events,
      warnings,
    };
  } finally {
    try {
      file?.close();
    } catch {
      // ignore
    }
    try {
      mod.FS.unlink(vpath);
    } catch {
      // ignore
    }
  }
}
