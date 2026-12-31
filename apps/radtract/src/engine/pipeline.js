// High-level RadTract pipeline combining NIfTI/streamline loading, tract parcellation,
// multi-map IBSI radiomics feature extraction, and output formatting.

import {
  createNiftiFromData,
  decodeNiftiBuffer,
  extractNiftiHeader,
  readNiftiImageData,
  sameNiftiGrid,
} from "@neurodesk/webapp-components/file-io";
import { parseTckBuffer, parseTrkBuffer } from "./streamlines.js";
import { parcellateBinaryMask, parcellateStreamlines } from "./parcellation.js";
import { extractTractFeatures, formatLongCsv, formatWideCsv } from "./radiomics.js";

// NIfTI xyzt_units spatial codes (bits 0..2): metres, millimetres, micrometres.
const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };

function spatialScaleMm(header) {
  return SPATIAL_UNIT_MM[(header?.xyztUnits ?? 0) & 7] || 1;
}

function assertSingle3dVolume(header, name) {
  const rank = header.dims[0];
  let frames = 1;
  for (let d = 4; d <= rank; d += 1) frames *= Math.max(1, header.dims[d] || 1);
  if (rank < 3 || frames > 1) {
    throw new Error(
      `"${name}" has ${frames} frames (shape ${header.dims.slice(1, rank + 1).join("×")}); RadTract requires 3D scalar or mask volumes.`,
    );
  }
}

function scaleAffineToMm(affine, scale) {
  return [
    [affine[0][0] * scale, affine[0][1] * scale, affine[0][2] * scale, affine[0][3] * scale],
    [affine[1][0] * scale, affine[1][1] * scale, affine[1][2] * scale, affine[1][3] * scale],
    [affine[2][0] * scale, affine[2][1] * scale, affine[2][2] * scale, affine[2][3] * scale],
    [0, 0, 0, 1],
  ];
}

export function suggestBinWidth(data, mask) {
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    if (mask && !mask[i]) continue;
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const range = maxV - minV;
  if (!Number.isFinite(range) || range <= 0) return 0.02;
  // Standard RadTract presets: FA/normalized [0, ~1.5] -> 0.02; diffusivity [0, ~0.05] -> 0.001
  if (range <= 0.05) return 0.001;
  if (range <= 2.0) return 0.02;
  return Number((range / 50).toPrecision(2));
}

export async function decodeScalarVolume(buffer, name = "map.nii.gz") {
  const raw = await decodeNiftiBuffer(buffer);
  const { data, header, dims } = readNiftiImageData(raw, Float32Array);
  assertSingle3dVolume(header, name);
  const headerBytes = extractNiftiHeader(raw);
  const unitScale = spatialScaleMm(header);
  return {
    name,
    data,
    dims,
    spacing: header.voxelSize.map((v) => (Math.abs(v) || 1) * unitScale),
    affine: scaleAffineToMm(header.affine, unitScale),
    header,
    headerBytes,
  };
}

const MAX_INT32 = 2_147_483_647;
export const MAX_SCALAR_MAPS = 32;
export const MAX_EXISTING_LABELS = 4096;
export const MAX_AGGREGATE_VOXELS = 128_000_000;
export const MAX_TOTAL_INPUT_BYTES = 512 * 1024 * 1024;
export const MAX_FEATURE_ROWS = 500_000; // Caps combined maps * (parcels + 1) * 105 rows well below V8 string limits

export async function decodeMaskVolume(buffer, name = "mask.nii.gz") {
  const raw = await decodeNiftiBuffer(buffer);
  // Decode through Float64Array so all exact 32-bit integer labels (up to 2^31 - 1) survive without Float32 rounding
  const { data, header, dims } = readNiftiImageData(raw, Float64Array);
  assertSingle3dVolume(header, name);
  const headerBytes = extractNiftiHeader(raw);
  const unitScale = spatialScaleMm(header);
  const labels = new Int32Array(data.length);
  const unique = new Set();
  for (let i = 0; i < data.length; i += 1) {
    const rawVal = data[i];
    if (!Number.isFinite(rawVal)) {
      throw new Error(`Mask "${name}" contains non-finite values.`);
    }
    const rounded = Math.round(rawVal);
    if (Math.abs(rawVal - rounded) > 1e-4) {
      throw new Error(`Mask "${name}" contains non-integer label value ${rawVal}; supply an integer label map.`);
    }
    if (rounded < 0) {
      throw new Error(`Mask "${name}" contains negative label value ${rounded}; labels must be non-negative integers.`);
    }
    if (rounded > MAX_INT32) {
      throw new Error(`Mask "${name}" contains label ${rounded} exceeding the 32-bit signed integer limit (${MAX_INT32}).`);
    }
    if (rounded > 0) {
      labels[i] = rounded;
      unique.add(rounded);
      if (unique.size > MAX_EXISTING_LABELS) {
        throw new Error(
          `Mask "${name}" contains more than ${MAX_EXISTING_LABELS} distinct parcel labels, exceeding the browser limit.`,
        );
      }
    }
  }
  return {
    name,
    data: labels,
    dims,
    spacing: header.voxelSize.map((v) => (Math.abs(v) || 1) * unitScale),
    affine: scaleAffineToMm(header.affine, unitScale),
    header,
    headerBytes,
    uniqueLabels: Array.from(unique).sort((a, b) => a - b),
  };
}

function encodeLabelNifti(labelsArray, headerBytes, dims) {
  let maxLabel = 0;
  for (let i = 0; i < labelsArray.length; i += 1) {
    if (labelsArray[i] > maxLabel) maxLabel = labelsArray[i];
  }
  if (maxLabel <= 255) {
    const u8 = labelsArray instanceof Uint8Array ? labelsArray : Uint8Array.from(labelsArray);
    return createNiftiFromData(u8, headerBytes, { dims, calMin: 0, calMax: maxLabel });
  }
  if (maxLabel <= 32767) {
    const i16 = Int16Array.from(labelsArray);
    return createNiftiFromData(i16, headerBytes, { dims, calMin: 0, calMax: maxLabel });
  }
  const i32 = labelsArray instanceof Int32Array ? labelsArray : Int32Array.from(labelsArray);
  return createNiftiFromData(i32, headerBytes, { dims, calMin: 0, calMax: maxLabel });
}

/**
 * Remap sparse or large integer labels (>255) to compact 1..K display IDs so NiiVue never
 * allocates a lookup table proportional to maxLabel, while downloads & CSVs keep exact IDs.
 */
function encodeDisplayLabelNifti(labelsArray, sortedLabels, headerBytes, dims) {
  let maxLabel = 0;
  for (let i = 0; i < sortedLabels.length; i += 1) {
    if (sortedLabels[i] > maxLabel) maxLabel = sortedLabels[i];
  }
  if (maxLabel <= 255) return null;
  const toCompact = new Map();
  for (let i = 0; i < sortedLabels.length; i += 1) {
    toCompact.set(sortedLabels[i], i + 1);
  }
  const compact = sortedLabels.length <= 255
    ? new Uint8Array(labelsArray.length)
    : new Int16Array(labelsArray.length);
  for (let i = 0; i < labelsArray.length; i += 1) {
    const v = labelsArray[i];
    if (v > 0) compact[i] = toCompact.get(v) ?? 0;
  }
  return createNiftiFromData(compact, headerBytes, { dims, calMin: 0, calMax: sortedLabels.length });
}

function deduplicateMapNames(scalarMaps) {
  const literalNames = new Set(scalarMaps.map((m) => m.name || "map.nii.gz"));
  const used = new Set();
  return scalarMaps.map((m) => {
    const base = m.name || "map.nii.gz";
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    const extMatch = base.match(/(\.nii(?:\.gz)?)$/i);
    const stem = extMatch ? base.slice(0, -extMatch[1].length) : base;
    const ext = extMatch ? extMatch[1] : "";
    let suffix = 2;
    let candidate = `${stem}_${suffix}${ext}`;
    while (used.has(candidate) || literalNames.has(candidate)) {
      suffix += 1;
      candidate = `${stem}_${suffix}${ext}`;
    }
    used.add(candidate);
    return candidate;
  });
}

/**
 * Run the complete RadTract workflow:
 * 1. Parcellate the white-matter tract into N along-tract parcels (from .trk/.tck streamlines,
 *    binary tract mask, or pre-parcellated multi-label NIfTI).
 * 2. Extract all 105 IBSI/PyRadiomics features across GLOBAL + each parcel for each scalar map.
 * 3. Return the parcellated NIfTI bytes, structured profiles, and CSV/JSON tables.
 */
export async function runRadtractPipeline({
  scalarMaps,
  tract,
  envelope = null,
  startRegion = null,
  parcellationType = "hyperplane",
  numParcels = 0, // 0 or null => automatic estimate (~5 voxels/parcel)
  binWidth = 0.02, // 0 or null => auto per map
  closeEnvelope = true,
  dilateEnvelope = false,
  postprocess = false,
  appVersion = "unknown",
  onProgress = null,
}) {
  if (!scalarMaps?.length) throw new Error("Load at least one diffusion scalar map NIfTI (e.g., FA, MD, RD, AD).");
  if (scalarMaps.length > MAX_SCALAR_MAPS) {
    throw new Error(`Too many scalar maps (${scalarMaps.length}). At most ${MAX_SCALAR_MAPS} scalar maps are supported per run.`);
  }
  if (!tract) throw new Error("Load a white-matter tract (.trk, .tck, or tract mask NIfTI).");

  const ref = scalarMaps[0];
  const totalVoxels = ref.dims[0] * ref.dims[1] * ref.dims[2] * scalarMaps.length;
  if (totalVoxels > MAX_AGGREGATE_VOXELS) {
    throw new Error(
      `Aggregate scalar map size (${totalVoxels.toLocaleString()} voxels) exceeds the browser memory budget (${MAX_AGGREGATE_VOXELS.toLocaleString()} voxels).`,
    );
  }
  for (let i = 1; i < scalarMaps.length; i += 1) {
    if (!sameNiftiGrid(ref.headerBytes, scalarMaps[i].headerBytes)) {
      throw new Error(`Scalar map "${scalarMaps[i].name}" does not match the physical grid of "${ref.name}".`);
    }
  }
  if (envelope && !sameNiftiGrid(ref.headerBytes, envelope.headerBytes)) {
    throw new Error(`Envelope mask "${envelope.name}" does not match the physical grid of "${ref.name}".`);
  }
  if (startRegion && !sameNiftiGrid(ref.headerBytes, startRegion.headerBytes)) {
    throw new Error(`Start region "${startRegion.name}" does not match the physical grid of "${ref.name}".`);
  }

  let parcResult;
  if (tract.kind === "streamlines") {
    if (parcellationType !== "hyperplane" && parcellationType !== "centerline") {
      throw new Error(
        `Parcellation method "${parcellationType}" is not valid for streamline inputs. Choose "hyperplane" or "centerline".`,
      );
    }
    parcResult = parcellateStreamlines({
      streamlines: tract.streamlines,
      dims: ref.dims,
      affine: ref.affine,
      voxelSize: ref.spacing,
      binaryEnvelope: envelope?.data ?? null,
      startRegion,
      numParcels: numParcels > 0 ? numParcels : null,
      parcellationType,
      dilateEnvelope,
      closeEnvelope,
      postprocess,
      onProgress: (f, msg) => onProgress?.(f * 0.55, msg),
    });
  } else if (tract.kind === "mask") {
    if (!sameNiftiGrid(ref.headerBytes, tract.headerBytes)) {
      throw new Error(`Tract mask "${tract.name}" does not match the physical grid of "${ref.name}".`);
    }
    if (parcellationType !== "geodesic" && parcellationType !== "existing") {
      throw new Error(
        `Parcellation method "${parcellationType}" requires a .trk/.tck streamline tractogram. For NIfTI tract masks, choose "geodesic" or "existing".`,
      );
    }
    if (parcellationType === "existing") {
      if (tract.uniqueLabels.length === 0) {
        throw new Error(`Tract mask "${tract.name}" contains no nonzero parcel labels.`);
      }
      let nz = 0;
      for (let i = 0; i < tract.data.length; i += 1) if (tract.data[i] > 0) nz += 1;
      parcResult = {
        parcellation: new Int32Array(tract.data),
        labels: [...tract.uniqueLabels],
        numParcels: tract.uniqueLabels.length,
        requestedParcels: tract.uniqueLabels.length,
        parcellationType: "existing",
        envelopeVoxels: nz,
        reducedFibers: 0,
        removedSameEnd: 0,
        svmConvergence: null,
      };
      onProgress?.(0.55, `Using ${tract.uniqueLabels.length} existing parcel label(s)…`);
    } else {
      onProgress?.(0.15, "Parcellating binary tract mask along geodesic axis…");
      parcResult = parcellateBinaryMask({
        maskData: tract.data,
        dims: ref.dims,
        affine: ref.affine,
        voxelSize: ref.spacing,
        numParcels: numParcels > 0 ? numParcels : 0,
        startRegion,
      });
      onProgress?.(0.55, `Created ${parcResult.numParcels} geodesic tract parcels`);
    }
  } else {
    throw new Error("Unsupported tract input.");
  }

  const projectedRows = scalarMaps.length * (parcResult.labels.length + 1) * 105;
  if (projectedRows > MAX_FEATURE_ROWS) {
    throw new Error(
      `Requested extraction (${scalarMaps.length} map(s) × ${parcResult.labels.length + 1} ROI(s) × 105 features = ${projectedRows.toLocaleString()} rows) exceeds the ${MAX_FEATURE_ROWS.toLocaleString()}-row browser output budget. Reduce the number of scalar maps or parcel labels per run.`,
    );
  }

  const baseName = tract.name.replace(/\.(trk|tck|nii)(\.gz)?$/i, "");
  const parcellationName = `${baseName}_parcellation.nii.gz`;
  const parcellationNifti = encodeLabelNifti(parcResult.parcellation, ref.headerBytes, ref.dims);
  const displayNifti = encodeDisplayLabelNifti(parcResult.parcellation, parcResult.labels, ref.headerBytes, ref.dims);
  const mapIds = deduplicateMapNames(scalarMaps);

  const allRows = [];
  const mapsSummary = [];
  for (let m = 0; m < scalarMaps.length; m += 1) {
    const map = scalarMaps[m];
    const mapId = mapIds[m];
    const resolvedBinWidth = binWidth && binWidth > 0 ? binWidth : suggestBinWidth(map.data, parcResult.parcellation);
    const extracted = extractTractFeatures({
      imageData: map.data,
      parcellation: parcResult.parcellation,
      dims: ref.dims,
      spacing: ref.spacing,
      mapName: mapId,
      parcellationName,
      binWidth: resolvedBinWidth,
      extractorVersion: appVersion,
      radtractVersion: "0.2.4",
      onProgress: (f, msg) => {
        const base = 0.55 + (m / scalarMaps.length) * 0.42;
        onProgress?.(base + (f * 0.42) / scalarMaps.length, `${mapId}: ${msg}`);
      },
    });
    for (let r = 0; r < extracted.rows.length; r += 1) {
      allRows.push(extracted.rows[r]);
    }
    const globalRec = extracted.parcels.find((p) => p.parcel === "GLOBAL");
    mapsSummary.push({
      name: mapId,
      sourceName: map.name,
      binWidth: resolvedBinWidth,
      excludedNonFiniteVoxels: globalRec?.excludedNonFiniteVoxels ?? 0,
      parcels: extracted.parcels,
      labels: extracted.labels,
    });
  }

  const longCsv = formatLongCsv(allRows);
  const wideCsv = formatWideCsv(allRows);
  const jsonPayload = {
    schema: "radtract-web-v1",
    appVersion,
    upstreamRadtractVersion: "0.2.4",
    settings: {
      parcellationType: parcResult.parcellationType,
      numParcels: parcResult.numParcels,
      requestedParcels: parcResult.requestedParcels,
      binWidth: binWidth > 0 ? binWidth : "auto",
      closeEnvelope,
      dilateEnvelope,
      postprocess,
    },
    inputs: {
      scalarMaps: mapsSummary.map((m) => ({ id: m.name, sourceName: m.sourceName, binWidth: m.binWidth })),
      tract: { name: tract.name, kind: tract.kind },
      startRegion: startRegion?.name ?? null,
      envelope: envelope?.name ?? null,
    },
    tract: {
      name: tract.name,
      kind: tract.kind,
      labels: parcResult.labels,
      envelopeVoxels: parcResult.envelopeVoxels,
      reducedFibers: parcResult.reducedFibers,
      removedSameEnd: parcResult.removedSameEnd,
      svmConvergence: parcResult.svmConvergence,
    },
    maps: mapsSummary.map((m) => ({
      name: m.name,
      sourceName: m.sourceName,
      binWidth: m.binWidth,
      excludedNonFiniteVoxels: m.excludedNonFiniteVoxels,
      parcels: m.parcels,
    })),
  };

  onProgress?.(1.0, "RadTract analysis complete");

  return {
    parcellation: parcResult.parcellation,
    labels: parcResult.labels,
    parcellationName,
    parcellationNifti,
    displayNifti,
    numParcels: parcResult.numParcels,
    parcellationType: parcResult.parcellationType,
    envelopeVoxels: parcResult.envelopeVoxels,
    reducedFibers: parcResult.reducedFibers,
    removedSameEnd: parcResult.removedSameEnd,
    svmConvergence: parcResult.svmConvergence,
    maps: mapsSummary,
    rows: allRows,
    longCsv,
    wideCsv,
    jsonText: JSON.stringify(jsonPayload, null, 2),
  };
}

export { parseTrkBuffer, parseTckBuffer };
