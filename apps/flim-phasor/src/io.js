import {
  readTiffStack,
  writeTiffStack,
} from "@neurodesk/webapp-components/file-io/tiff";
import {
  parseSimfcsRef,
  parseSimfcsR64,
  sumReferenceDecay,
  parseReferenceDecayCsv,
} from "@neurodesk/flim-phasor";

function validateTcspcStackMeta(stack, fileName) {
  if (stack.samplesPerPixel && stack.samplesPerPixel > 1) {
    throw new Error(
      `${fileName} has ${stack.samplesPerPixel} samples per pixel (RGB/multi-channel). FLIM Phasor requires a single-channel photon-count stack.`,
    );
  }
  const meta = stack.metadata || {};
  const label = meta.kind === "ome" ? "OME-TIFF" : meta.kind === "imagej" ? "ImageJ hyperstack" : "TIFF stack";
  if (meta.sizeC != null && meta.sizeC > 1) {
    throw new Error(
      `${fileName} is a multi-channel ${label} (${meta.sizeC} channels). Extract a single channel before FLIM phasor analysis.`,
    );
  }
  if (meta.sizeZ != null && meta.sizeZ > 1 && meta.sizeT != null && meta.sizeT > 1) {
    throw new Error(
      `${fileName} is a 4D ${label} with both Z (${meta.sizeZ}) and T (${meta.sizeT}) dimensions. Supply a single 2D+decay TCSPC stack.`,
    );
  }
  if (!Number.isInteger(stack.pages) || stack.pages < 4) {
    throw new Error(
      `${fileName} has ${stack.pages} TIFF pages; a TCSPC decay stack requires at least 4 temporal bins.`,
    );
  }
}

function decodeTextAutoEncoding(arrayBuffer, fileName) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  // Reject BOM-less UTF-16 (embedded NUL bytes) with a clear encoding message
  const sampleLen = Math.min(bytes.byteLength, 512);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) nulCount++;
  }
  if (nulCount > 4) {
    throw new Error(
      `${fileName} appears to be UTF-16 without a byte-order mark (or binary). Save the reference decay table as UTF-8 or UTF-16 with BOM.`,
    );
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export async function decodePrimaryFlimFile(fileName, arrayBuffer) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".ref")) {
    const parsed = parseSimfcsRef(arrayBuffer);
    return {
      kind: "simfcs",
      format: "simfcs-ref",
      ...parsed,
    };
  }
  if (lower.endsWith(".r64")) {
    const parsed = await parseSimfcsR64(arrayBuffer);
    return {
      kind: "simfcs",
      format: "simfcs-r64",
      ...parsed,
    };
  }
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) {
    const stack = await readTiffStack(arrayBuffer);
    validateTcspcStackMeta(stack, fileName);
    return {
      kind: "tcspc",
      format: "tcspc-tiff",
      bins: stack.pages,
      height: stack.height,
      width: stack.width,
      data: stack.data,
      dtype: stack.dtype,
    };
  }
  throw new Error(
    `Unsupported FLIM file "${fileName}". Supported formats: TCSPC multi-page TIFF (.tif, .tiff) and pre-referenced SimFCS (.ref, .r64).`,
  );
}

export async function decodeReferenceFlimFile(fileName, arrayBuffer) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) {
    const stack = await readTiffStack(arrayBuffer);
    validateTcspcStackMeta(stack, fileName);
    return {
      format: "tcspc-tiff",
      bins: stack.pages,
      decay: sumReferenceDecay(stack.data, stack.pages, stack.height, stack.width),
    };
  }
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) {
    const text = decodeTextAutoEncoding(arrayBuffer, fileName);
    const decay = parseReferenceDecayCsv(text);
    return {
      format: "decay-csv",
      bins: decay.length,
      decay,
    };
  }
  throw new Error(
    `Unsupported IRF reference file "${fileName}". Use a TCSPC TIFF stack (.tif/.tiff) or 1D decay curve (.csv/.tsv).`,
  );
}

export function encodeFloat32MapTiff(values, width, height, description) {
  const f32 = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    f32[i] = Number.isFinite(v) ? v : Number.NaN;
  }
  return writeTiffStack({ width, height, data: f32, description });
}

export function encodePhasorStackTiff(intensity, g, s, width, height, description) {
  const n = width * height;
  const stacked = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    stacked[i] = Number.isFinite(intensity[i]) ? intensity[i] : Number.NaN;
    stacked[n + i] = Number.isFinite(g[i]) ? g[i] : Number.NaN;
    stacked[2 * n + i] = Number.isFinite(s[i]) ? s[i] : Number.NaN;
  }
  return writeTiffStack({ width, height, data: stacked, description });
}

export function encodeCursorMaskTiff(maskUint8, width, height, description) {
  return writeTiffStack({ width, height, data: maskUint8, description });
}
