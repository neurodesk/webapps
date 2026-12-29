const bytes = (value) => value instanceof Uint8Array ? value : new Uint8Array(value);

const SCALAR_TYPES = Object.freeze({
  2: { read: "getUint8", write: "setUint8", bytes: 1, bigint: false },
  4: { read: "getInt16", write: "setInt16", bytes: 2, bigint: false },
  8: { read: "getInt32", write: "setInt32", bytes: 4, bigint: false },
  16: { read: "getFloat32", write: "setFloat32", bytes: 4, bigint: false },
  64: { read: "getFloat64", write: "setFloat64", bytes: 8, bigint: false },
  256: { read: "getInt8", write: "setInt8", bytes: 1, bigint: false },
  512: { read: "getUint16", write: "setUint16", bytes: 2, bigint: false },
  768: { read: "getUint32", write: "setUint32", bytes: 4, bigint: false },
  1024: { read: "getBigInt64", write: "setBigInt64", bytes: 8, bigint: true },
  1280: { read: "getBigUint64", write: "setBigUint64", bytes: 8, bigint: true },
});

const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };

const SHEARED_SFORM_MESSAGE =
  "NIfTI sform is not orthonormal (sheared) and there is no qform; resample it to an orthogonal grid.";

// Minimum Szymkiewicz-Simpson foreground overlap (overlap / min(fixedFg, movingFg)) before warning.
// Small slabs/ROIs aligned accurately reach ~0.85-1.0; diverged registrations or air-only outputs fall below 0.15.
export const MIN_REGISTRATION_OVERLAP = 0.15;

function parseNifti1Header(input) {
  if (input.byteLength < 348) return null;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let littleEndian;
  if (view.getInt32(0, true) === 348) littleEndian = true;
  else if (view.getInt32(0, false) === 348) littleEndian = false;
  else return null;
  if (input[344] !== 0x6e || input[345] !== 0x2b || input[346] !== 0x31 || input[347] !== 0x00) return null;
  const dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + i * 2, littleEndian));
  const pixDims = Array.from({ length: 8 }, (_, i) => view.getFloat32(76 + i * 4, littleEndian));
  const datatype = view.getInt16(70, littleEndian);
  const voxOffset = view.getFloat32(108, littleEndian);
  const sclSlope = view.getFloat32(112, littleEndian);
  const sclInter = view.getFloat32(116, littleEndian);
  const xyztUnits = view.getUint8(123);
  const qformCode = view.getInt16(252, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);
  const sform = [
    Array.from({ length: 4 }, (_, c) => view.getFloat32(280 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(296 + c * 4, littleEndian)),
    Array.from({ length: 4 }, (_, c) => view.getFloat32(312 + c * 4, littleEndian)),
  ];
  const qb = view.getFloat32(256, littleEndian);
  const qc = view.getFloat32(260, littleEndian);
  const qd = view.getFloat32(264, littleEndian);
  const qx = view.getFloat32(268, littleEndian);
  const qy = view.getFloat32(272, littleEndian);
  const qz = view.getFloat32(276, littleEndian);
  const sqr = qb * qb + qc * qc + qd * qd;
  const qa = sqr >= 1 ? 0 : Math.sqrt(1 - sqr);
  const qfac = pixDims[0] < 0 ? -1 : 1;
  const rot = [
    [qa * qa + qb * qb - qc * qc - qd * qd, 2 * (qb * qc - qa * qd), 2 * (qb * qd + qa * qc)],
    [2 * (qb * qc + qa * qd), qa * qa + qc * qc - qb * qb - qd * qd, 2 * (qc * qd - qa * qb)],
    [2 * (qb * qd - qa * qc), 2 * (qc * qd + qa * qb), qa * qa + qd * qd - qb * qb - qc * qc],
  ];
  const qform = [
    [rot[0][0] * pixDims[1], rot[0][1] * pixDims[2], rot[0][2] * pixDims[3] * qfac, qx],
    [rot[1][0] * pixDims[1], rot[1][1] * pixDims[2], rot[1][2] * pixDims[3] * qfac, qy],
    [rot[2][0] * pixDims[1], rot[2][1] * pixDims[2], rot[2][2] * pixDims[3] * qfac, qz],
  ];
  return { view, littleEndian, dims, pixDims, datatype, voxOffset, sclSlope, sclInter, xyztUnits, qformCode, sformCode, sform, qform };
}

function isOrthonormalAffine(affine, tol = 1e-4) {
  const norms = [0, 1, 2].map((c) => Math.hypot(affine[0][c], affine[1][c], affine[2][c]));
  if (norms.some((n) => !Number.isFinite(n) || n <= 0)) return false;
  const cols = [0, 1, 2].map((c) => [affine[0][c] / norms[c], affine[1][c] / norms[c], affine[2][c] / norms[c]]);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const dot = cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2];
      if (!Number.isFinite(dot) || Math.abs(dot - (i === j ? 1 : 0)) > tol) return false;
    }
  }
  return true;
}

function affineToQuaternion(affine) {
  let r11 = affine[0][0];
  let r12 = affine[0][1];
  let r13 = affine[0][2];
  let r21 = affine[1][0];
  let r22 = affine[1][1];
  let r23 = affine[1][2];
  let r31 = affine[2][0];
  let r32 = affine[2][1];
  let r33 = affine[2][2];

  const dx = Math.hypot(r11, r21, r31) || 1;
  const dy = Math.hypot(r12, r22, r32) || 1;
  const dz = Math.hypot(r13, r23, r33) || 1;
  r11 /= dx;
  r21 /= dx;
  r31 /= dx;
  r12 /= dy;
  r22 /= dy;
  r32 /= dy;
  r13 /= dz;
  r23 /= dz;
  r33 /= dz;

  const det = r11 * (r22 * r33 - r23 * r32) - r12 * (r21 * r33 - r23 * r31) + r13 * (r21 * r32 - r22 * r31);
  const qfac = det >= 0 ? 1 : -1;
  if (qfac < 0) {
    r13 = -r13;
    r23 = -r23;
    r33 = -r33;
  }

  let a = r11 + r22 + r33 + 1;
  let b;
  let c;
  let d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = 0.25 * (r32 - r23) / a;
    c = 0.25 * (r13 - r31) / a;
    d = 0.25 * (r21 - r12) / a;
  } else {
    const xd = 1 + r11 - (r22 + r33);
    const yd = 1 + r22 - (r11 + r33);
    const zd = 1 + r33 - (r11 + r22);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (r12 + r21) / b;
      d = 0.25 * (r13 + r31) / b;
      a = 0.25 * (r32 - r23) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (r12 + r21) / c;
      d = 0.25 * (r23 + r32) / c;
      a = 0.25 * (r13 - r31) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(0, zd));
      b = 0.25 * (r13 + r31) / d;
      c = 0.25 * (r23 + r32) / d;
      a = 0.25 * (r21 - r12) / d;
    }
    if (a < 0) {
      b = -b;
      c = -c;
      d = -d;
    }
  }
  return {
    qfac,
    pixdim: [dx, dy, dz],
    quatern: [b, c, d],
    qoffset: [affine[0][3], affine[1][3], affine[2][3]],
  };
}

/**
 * Validate, sanitize non-finite voxels (replacing NaN/Inf with 0), and harmonize conflicting
 * sform/qform headers before Greedy reads an uncompressed NIfTI-1 volume.
 * Non-NIfTI buffers are returned untouched so unit tests using stub buffers keep working.
 */
export function prepareNiftiForGreedy(
  value,
  { label = "The image", allowConstant = true, sanitizeNonFinite = true } = {},
) {
  const input = bytes(value);
  const header = parseNifti1Header(input);
  if (!header) {
    return { bytes: input, harmonized: false, shearedWithQform: false, nonFiniteCount: 0, notices: [] };
  }
  const { view, littleEndian, dims, pixDims, datatype, voxOffset, sclSlope, sclInter, qformCode, sformCode, sform, qform } = header;
  const rank = Math.max(1, Math.min(7, dims[0]));
  let frames = 1;
  for (let d = 4; d <= rank; d += 1) frames *= Math.max(1, dims[d]);
  if (frames > 1) {
    throw new Error(`${label} has ${frames} volumes (4D). Extract a single 3D volume first.`);
  }
  if (rank < 3 || dims[1] < 1 || dims[2] < 1 || dims[3] < 1) {
    throw new Error(`${label} is not a 3D volume.`);
  }

  const notices = [];
  let out = input;
  let harmonized = false;
  let shearedWithQform = false;

  if (sformCode > 0) {
    if (!isOrthonormalAffine(sform)) {
      if (qformCode <= 0) throw new Error(SHEARED_SFORM_MESSAGE);
      shearedWithQform = true;
      notices.push(
        `Warning: ${label} has a sheared sform; Greedy uses the orthogonal qform instead, which may differ from the viewer.`,
      );
    } else if (qformCode > 0) {
      let agrees = true;
      for (let r = 0; r < 3 && agrees; r += 1) {
        for (let c = 0; c < 4; c += 1) {
          if (Math.abs(sform[r][c] - qform[r][c]) > 1e-4) {
            agrees = false;
            break;
          }
        }
      }
      if (agrees) {
        const norms = [0, 1, 2].map((c) => Math.hypot(sform[0][c], sform[1][c], sform[2][c]));
        if (!norms.every((n, i) => Math.abs(n - pixDims[i + 1]) <= 1e-4)) agrees = false;
      }
      if (!agrees) {
        out = out === input ? new Uint8Array(input) : out;
        const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const { qfac, pixdim, quatern, qoffset } = affineToQuaternion(sform);
        outView.setFloat32(76, qfac, littleEndian);
        outView.setFloat32(80, pixdim[0], littleEndian);
        outView.setFloat32(84, pixdim[1], littleEndian);
        outView.setFloat32(88, pixdim[2], littleEndian);
        outView.setFloat32(256, quatern[0], littleEndian);
        outView.setFloat32(260, quatern[1], littleEndian);
        outView.setFloat32(264, quatern[2], littleEndian);
        outView.setFloat32(268, qoffset[0], littleEndian);
        outView.setFloat32(272, qoffset[1], littleEndian);
        outView.setFloat32(276, qoffset[2], littleEndian);
        harmonized = true;
        notices.push(`${label} header qform disagreed with sform and was harmonized to match sform.`);
      }
    }
  }

  let nonFiniteCount = 0;
  const needVoxelScan = !allowConstant || (sanitizeNonFinite && (datatype === 16 || datatype === 64));
  if (needVoxelScan) {
    const type = SCALAR_TYPES[datatype];
    if (!type) {
      throw new Error(`${label} uses unsupported NIfTI datatype ${datatype}. Choose a scalar 3D image.`);
    }
    const offset = Math.ceil(voxOffset);
    const count = dims[1] * dims[2] * dims[3];
    if (!Number.isSafeInteger(offset) || offset < 348 || offset + count * type.bytes > view.byteLength) {
      throw new Error(`${label} has truncated or invalid NIfTI voxel data.`);
    }
    const scaled = Number.isFinite(sclSlope) && sclSlope !== 0;
    const slope = scaled ? sclSlope : 1;
    const inter = scaled && Number.isFinite(sclInter) ? sclInter : 0;
    let min = Infinity;
    let max = -Infinity;
    let finiteCount = 0;
    for (let i = 0; i < count; i += 1) {
      const raw = view[type.read](offset + i * type.bytes, littleEndian);
      const val = (type.bigint ? Number(raw) : raw) * slope + inter;
      if (!Number.isFinite(val)) {
        nonFiniteCount += 1;
        continue;
      }
      finiteCount += 1;
      if (val < min) min = val;
      if (val > max) max = val;
    }
    const fillValue = Number.isFinite(min) && min < -500 ? min : 0;
    const hasVariation = finiteCount > 0 && (max > min || (nonFiniteCount > 0 && min !== fillValue));
    if (!allowConstant && !hasVariation) {
      const valueText = finiteCount > 0 ? ` (all finite voxels equal ${min})` : " (no finite voxels)";
      throw new Error(`${label} has no finite intensity variation${valueText} and cannot be registered.`);
    }
    if (nonFiniteCount > 0 && sanitizeNonFinite) {
      out = out === input ? new Uint8Array(input) : out;
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const rawFill = slope !== 0 ? (fillValue - inter) / slope : fillValue;
      const fillRaw = Number.isFinite(rawFill) ? rawFill : 0;
      for (let i = 0; i < count; i += 1) {
        const raw = outView[type.read](offset + i * type.bytes, littleEndian);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        if (!Number.isFinite(val)) {
          outView[type.write](offset + i * type.bytes, fillRaw, littleEndian);
        }
      }
      const noun = nonFiniteCount === 1 ? "voxel" : "voxels";
      const fillLabel = Number.isInteger(fillValue) ? String(fillValue) : String(Number(fillValue.toFixed(2)));
      notices.push(`Replaced ${nonFiniteCount} non-finite ${noun} with ${fillLabel} in ${label}.`);
    }
  }

  return { bytes: out, harmonized, shearedWithQform, nonFiniteCount, notices };
}

export function harmonizeNiftiSform(value) {
  return prepareNiftiForGreedy(value, { allowConstant: true, sanitizeNonFinite: false }).bytes;
}

export function validateNifti3D(value, options = {}) {
  return prepareNiftiForGreedy(value, { allowConstant: false, sanitizeNonFinite: true, ...options });
}

function voxelVolumeMm3(header) {
  const scale = SPATIAL_UNIT_MM[header.xyztUnits & 7] || 1;
  const affine = header.sformCode > 0 ? header.sform : (header.qformCode > 0 ? header.qform : null);
  if (affine) {
    const det =
      affine[0][0] * (affine[1][1] * affine[2][2] - affine[1][2] * affine[2][1])
      - affine[0][1] * (affine[1][0] * affine[2][2] - affine[1][2] * affine[2][0])
      + affine[0][2] * (affine[1][0] * affine[2][1] - affine[1][1] * affine[2][0]);
    const vol = Math.abs(det) * scale ** 3;
    if (Number.isFinite(vol) && vol > 0) return vol;
  }
  const dx = Math.abs(header.pixDims[1]) || 1;
  const dy = Math.abs(header.pixDims[2]) || 1;
  const dz = Math.abs(header.pixDims[3]) || 1;
  return dx * dy * dz * scale ** 3;
}

function readScalarValues(input) {
  const header = parseNifti1Header(input);
  if (!header) return null;
  const type = SCALAR_TYPES[header.datatype];
  if (!type) return null;
  const offset = Math.ceil(header.voxOffset);
  const count = header.dims[1] * header.dims[2] * header.dims[3];
  if (!Number.isSafeInteger(offset) || offset < 348 || offset + count * type.bytes > header.view.byteLength) return null;
  const scaled = Number.isFinite(header.sclSlope) && header.sclSlope !== 0;
  const slope = scaled ? header.sclSlope : 1;
  const inter = scaled && Number.isFinite(header.sclInter) ? header.sclInter : 0;
  const values = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const raw = header.view[type.read](offset + i * type.bytes, header.littleEndian);
    values[i] = (type.bigint ? Number(raw) : raw) * slope + inter;
  }
  return { values, header };
}

function foregroundStats(data) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (!Number.isFinite(val)) continue;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (!Number.isFinite(min) || min === max) {
    return { min, max, threshold: Infinity, count: 0, constant: true };
  }
  const threshold = min < -500 ? -500 : min + 0.05 * (max - min);
  let count = 0;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (Number.isFinite(val) && val > threshold) count += 1;
  }
  return { min, max, threshold, count, constant: false };
}

/**
 * Measure foreground overlap between fixed and resliced images: overlap volume divided by the
 * smaller of the fixed and moving foreground volumes (Szymkiewicz-Simpson coefficient), using a
 * foreground intensity threshold on the output rather than raw `!== 0`.
 */
export function computeRegistrationOverlap(fixedBytes, reslicedBytes, movingBytes = null) {
  const fixedVol = readScalarValues(bytes(fixedBytes));
  const reslicedVol = readScalarValues(bytes(reslicedBytes));
  if (!fixedVol || !reslicedVol || fixedVol.values.length !== reslicedVol.values.length || fixedVol.values.length === 0) {
    return null;
  }
  const fixed = fixedVol.values;
  const resliced = reslicedVol.values;
  const fixedFg = foregroundStats(fixed);
  const reslicedFg = foregroundStats(resliced);
  const fixedVoxVol = voxelVolumeMm3(fixedVol.header);
  const fixedFgMm3 = fixedFg.count * fixedVoxVol;

  let outThreshold = reslicedFg.threshold;
  let movingFgMm3 = null;
  if (movingBytes) {
    const movingVol = readScalarValues(bytes(movingBytes));
    if (movingVol) {
      const movingFg = foregroundStats(movingVol.values);
      outThreshold = movingFg.threshold;
      movingFgMm3 = movingFg.count * voxelVolumeMm3(movingVol.header);
    }
  }

  let outputFgCount = 0;
  let overlapCount = 0;
  for (let i = 0; i < fixed.length; i += 1) {
    const rv = resliced[i];
    const isOutFg = Number.isFinite(rv) && rv !== 0 && rv > outThreshold;
    if (isOutFg) {
      outputFgCount += 1;
      if (fixed[i] > fixedFg.threshold) overlapCount += 1;
    }
  }
  const outputConstant = reslicedFg.constant || outputFgCount === 0;
  const overlapMm3 = overlapCount * fixedVoxVol;
  const denomMm3 = movingFgMm3 !== null && movingFgMm3 > 0
    ? Math.min(fixedFgMm3, movingFgMm3)
    : fixedFgMm3;
  const overlapFraction = !outputConstant && denomMm3 > 0 ? Math.min(1, overlapMm3 / denomMm3) : 0;
  return {
    overlapFraction,
    outputNonzeroFraction: outputFgCount / fixed.length,
    outputConstant,
  };
}

export async function loadGreedy(moduleUrl, threads = Math.min(8, navigator.hardwareConcurrency || 1)) {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
    throw new Error("Greedy needs cross-origin isolation for threaded WebAssembly.");
  }
  if (!Number.isInteger(threads) || threads < 1) throw new Error("Greedy thread count must be a positive integer.");
  const api = await import(/* @vite-ignore */ moduleUrl);
  await api.default();
  await api.initThreadPool(threads);
  return api;
}

// The apps start the affine from aligned image centres (Greedy's `-ia-image-centers`),
// as they always have; the command line defaults to Greedy's identity start.
export function registerGreedy({ api, fixed, moving, mode = "affine", iterations = "100x50x10", onProgress = () => {} }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!new Set(["affine", "deformable"]).has(mode)) throw new Error("Registration mode must be affine or deformable.");
  const fixedPrep = prepareNiftiForGreedy(fixed, { label: "The fixed image", allowConstant: false, sanitizeNonFinite: true });
  const movingPrep = prepareNiftiForGreedy(moving, { label: "The moving image", allowConstant: false, sanitizeNonFinite: true });
  const fixedBytes = fixedPrep.bytes;
  const movingBytes = movingPrep.bytes;
  const notices = [...fixedPrep.notices, ...movingPrep.notices];
  onProgress("Running affine NMI registration");
  const matrix = api.register_affine_wasm(fixedBytes, movingBytes, "NMI", iterations, true);
  if (mode === "affine") {
    onProgress("Reslicing the moving image");
    return { image: api.reslice_affine(fixedBytes, movingBytes, matrix), matrix, warp: null, notices };
  }
  onProgress("Affine complete; running deformable NMI registration");
  const warp = api.register_nmi_svf_wasm(fixedBytes, movingBytes, matrix, iterations);
  onProgress("Reslicing the moving image");
  return { image: api.reslice_warp_affine(fixedBytes, movingBytes, warp, matrix), matrix, warp, notices };
}

// `initial`, the text of a Greedy `-ia` matrix, replaces the image-centre start.
// `metric` accepts `"NMI"` (default), `"SSD"`, or `"NCC RxRxR"` (e.g. `"NCC 4x4x4"`).
export function registerAffineGreedy({ api, fixed, moving, mask = null, metric = "NMI", iterations = "100x50x10", initial = null }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  const fixedBytes = harmonizeNiftiSform(fixed);
  const movingBytes = harmonizeNiftiSform(moving);
  const maskBytes = mask === null ? null : harmonizeNiftiSform(mask);
  if (initial !== null || maskBytes !== null || metric !== "NMI") {
    return api.register_affine_masked_wasm(
      fixedBytes,
      movingBytes,
      maskBytes,
      metric,
      iterations,
      initial === null,
      initial,
    );
  }
  return api.register_affine_wasm(fixedBytes, movingBytes, "NMI", iterations, true);
}

const RIGID_OPTIONS = new Set([
  "api",
  "fixed",
  "moving",
  "mask",
  "metric",
  "iterations",
  "initial",
  "initMode",
  "imageCenters",
]);

// A rigid (6 DOF) registration from the identity (scanner alignment), from aligned image centres
// (`initMode: "centers"` or `imageCenters: true`, matching Greedy's `-ia-image-centers`), or from
// `initial`, the text of a Greedy `-ia` matrix.
export function registerRigidGreedy(options) {
  if (!options || typeof options !== "object") throw new Error("Greedy options must be an object.");
  const unknown = Object.keys(options).filter((key) => !RIGID_OPTIONS.has(key));
  if (unknown.length) {
    throw new Error(`Unknown registerRigidGreedy option: ${unknown.join(", ")}.`);
  }
  const {
    api,
    fixed,
    moving,
    mask = null,
    metric = "NMI",
    iterations = "100x50x10",
    initial = null,
    initMode = null,
    imageCenters,
  } = options;
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (initMode !== null && initMode !== "identity" && initMode !== "centers") {
    throw new Error(`initMode must be "identity" or "centers", not "${initMode}".`);
  }
  if (imageCenters !== undefined && typeof imageCenters !== "boolean") {
    throw new Error("imageCenters must be a boolean.");
  }
  if (initMode !== null && imageCenters !== undefined && imageCenters !== (initMode === "centers")) {
    throw new Error("initMode and imageCenters conflict.");
  }
  if (initial !== null && (initMode === "centers" || imageCenters === true)) {
    throw new Error('Cannot combine image-center initialization with an explicit initial matrix.');
  }
  const useCenters = initial !== null
    ? false
    : (initMode !== null ? initMode === "centers" : Boolean(imageCenters));
  return api.register_rigid_masked_wasm(
    harmonizeNiftiSform(fixed),
    harmonizeNiftiSform(moving),
    mask === null ? null : harmonizeNiftiSform(mask),
    metric,
    iterations,
    useCenters,
    initial,
  );
}

// `greedy -sv -m METRIC [-gm MASK] -it MATRIX`: the stationary-velocity warp (raw .nii, physical
// LPS displacement on the fixed grid) that acts before `matrix`, Greedy's RAS text mapping fixed
// points to moving points. `mask`, raw .nii bytes on the fixed grid, limits where the metric counts.
export function registerSvfGreedy({ api, fixed, moving, matrix, mask = null, metric = "NCC 2x2x2", iterations = "100x50x0" }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  return api.register_svf_masked_wasm(
    harmonizeNiftiSform(fixed),
    harmonizeNiftiSform(moving),
    mask === null ? null : harmonizeNiftiSform(mask),
    matrix,
    metric,
    iterations,
  );
}

function formatInterpolation(interpolation) {
  if (typeof interpolation === "string") {
    const trimmed = interpolation.trim();
    const parts = trimmed.split(/\s+/);
    const kind = parts[0]?.toLowerCase();
    if (kind === "linear" && parts.length === 1) return "LINEAR";
    if ((kind === "nearest" || kind === "nn") && parts.length === 1) return "NN";
    if (kind === "bspline" && parts.length <= 2) {
      const order = parts.length === 2 ? Number(parts[1]) : 3;
      if (Number.isInteger(order) && order >= 0 && order <= 5) return `BSPLINE ${order}`;
    }
    if (kind === "gaussian" && (parts.length === 2 || parts.length === 3)) {
      const sigma = Number(parts[1]);
      const alpha = parts.length === 3 ? Number(parts[2]) : 1.0;
      if (Number.isFinite(sigma) && sigma > 0 && Number.isFinite(alpha) && alpha > 0) {
        return `GAUSSIAN ${sigma} ${alpha}`;
      }
    }
    throw new Error("Invalid resampling settings.");
  }
  if (interpolation && typeof interpolation === "object") {
    const type = String(interpolation.type ?? "").toLowerCase();
    if (type === "linear") return "LINEAR";
    if (type === "nearest" || type === "nn") return "NN";
    if (type === "bspline") {
      const order = interpolation.order ?? 3;
      if (!Number.isInteger(order) || order < 0 || order > 5) throw new Error("Invalid resampling settings.");
      return `BSPLINE ${order}`;
    }
    if (type === "gaussian") {
      const sigma = interpolation.sigma;
      const alpha = interpolation.alpha ?? 1.0;
      if (!Number.isFinite(sigma) || sigma <= 0 || !Number.isFinite(alpha) || alpha <= 0) {
        throw new Error("Invalid resampling settings.");
      }
      return `GAUSSIAN ${sigma} ${alpha}`;
    }
  }
  throw new Error("Invalid resampling settings.");
}

export function registerMultichannelAffineGreedy({
  api,
  channels,
  dof = 12,
  fixedMask = null,
  movingMask = null,
  metric = "NCC 4x4x4",
  iterations = "100x50x10",
  imageCenters = false,
  initial = null,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one registration channel is required.");
  const session = new api.RegistrationChannels();
  try {
    for (const channel of channels) {
      session.add_channel(channel.weight ?? 1.0, harmonizeNiftiSform(channel.fixed), harmonizeNiftiSform(channel.moving));
    }
    if (fixedMask !== null) session.set_fixed_mask(harmonizeNiftiSform(fixedMask));
    if (movingMask !== null) session.set_moving_mask(harmonizeNiftiSform(movingMask));
    return session.register_affine(dof, metric, iterations, imageCenters, initial);
  } finally {
    session.free();
  }
}

function registerMultichannelDeformableGreedy(method, {
  api,
  channels,
  fixedMask = null,
  movingMask = null,
  matrix = null,
  metric = "NCC 4x4x4",
  iterations = "100x50x10",
  warpPrecision = 0.1,
  restrictDeformation = null,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one registration channel is required.");
  if (restrictDeformation !== null) {
    const weights = (Array.isArray(restrictDeformation) || ArrayBuffer.isView(restrictDeformation)) ? [...restrictDeformation] : null;
    if (!weights || weights.length !== 3 || weights.some((w) => !Number.isFinite(w) || w < 0 || !Number.isFinite(Math.fround(w))) || weights.every((w) => Math.fround(w) === 0)) {
      throw new Error("restrictDeformation takes three finite, non-negative weights that are not all zero.");
    }
  }
  const session = new api.RegistrationChannels();
  try {
    for (const channel of channels) {
      session.add_channel(channel.weight ?? 1.0, harmonizeNiftiSform(channel.fixed), harmonizeNiftiSform(channel.moving));
    }
    if (fixedMask !== null) session.set_fixed_mask(harmonizeNiftiSform(fixedMask));
    if (movingMask !== null) session.set_moving_mask(harmonizeNiftiSform(movingMask));
    // ANTs' --restrict-deformation: weights on the fixed grid's i, j, k axes.
    if (restrictDeformation !== null) session.set_restrict_deformation(Float64Array.from(restrictDeformation));
    const result = session[method](metric, iterations, matrix, warpPrecision);
    try {
      return { warp: result.forward, inverseWarp: result.inverse };
    } finally {
      result.free();
    }
  } finally {
    session.free();
  }
}

export function registerMultichannelSvfGreedy(options) {
  return registerMultichannelDeformableGreedy("register_svf", options);
}

export function registerMultichannelCompositiveGreedy(options) {
  return registerMultichannelDeformableGreedy("register_compositive", options);
}

export function registerSvfWithInverseGreedy({
  api,
  fixed,
  moving,
  matrix = null,
  mask = null,
  movingMask = null,
  metric = "NCC 2x2x2",
  iterations = "100x50x0",
  warpPrecision = 0.1,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  const result = api.register_svf_with_inverse_wasm(
    harmonizeNiftiSform(fixed),
    harmonizeNiftiSform(moving),
    mask === null ? null : harmonizeNiftiSform(mask),
    movingMask === null ? null : harmonizeNiftiSform(movingMask),
    matrix,
    metric,
    iterations,
    warpPrecision,
  );
  try {
    return { warp: result.forward, inverseWarp: result.inverse };
  } finally {
    result.free();
  }
}

export function invertWarpGreedy({ api, warp, warpPrecision = 0.1 }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  return api.invert_warp_wasm(bytes(warp), warpPrecision);
}

export function resliceGreedy({ api, fixed, moving, registration, precedingMatrix = null, interpolation = "linear", fill = 0, harmonizeSform = true }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!registration?.matrix || !registration?.warp) throw new Error("Greedy deformable transforms are required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const fixedBytes = harmonizeSform ? harmonizeNiftiSform(fixed) : bytes(fixed);
  const movingBytes = harmonizeSform ? harmonizeNiftiSform(moving) : bytes(moving);
  const mode = formatInterpolation(interpolation);
  if (mode === "LINEAR" || mode === "NN") {
    return api.reslice_warp_affine_options(
      fixedBytes,
      movingBytes,
      bytes(registration.warp),
      registration.matrix,
      precedingMatrix,
      mode === "NN",
      fill,
    );
  }
  return api.reslice_warp_affine_interpolated(
    fixedBytes,
    movingBytes,
    bytes(registration.warp),
    registration.matrix,
    precedingMatrix,
    mode,
    fill,
  );
}

export function resliceAffineGreedy({ api, fixed, moving, matrix, interpolation = "linear", fill = 0, harmonizeSform = true }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!matrix) throw new Error("A Greedy affine transform is required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const fixedBytes = harmonizeSform ? harmonizeNiftiSform(fixed) : bytes(fixed);
  const movingBytes = harmonizeSform ? harmonizeNiftiSform(moving) : bytes(moving);
  const mode = formatInterpolation(interpolation);
  if (mode === "LINEAR" || mode === "NN") {
    return api.reslice_affine_options(fixedBytes, movingBytes, matrix, mode === "NN", fill);
  }
  return api.reslice_affine_interpolated(fixedBytes, movingBytes, matrix, mode, fill);
}

// Reslice through an arbitrary chain of `{ affine, invert? }` and `{ warp, invert? }` steps in
// Greedy `-r` order, with any supported interpolation (`linear`, `nearest`, `bspline 4`, `gaussian 1 2`).
// Pass `harmonizeSform: false` when applying transforms computed in qform space by older versions or native Greedy.
export function resliceChainGreedy({ api, fixed, moving, transforms, interpolation = "linear", fill = 0, harmonizeSform = true }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(transforms) || transforms.length === 0) throw new Error("At least one transform is required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const mode = formatInterpolation(interpolation);
  const chain = new api.ResliceChain();
  try {
    for (const step of transforms) {
      if (step?.affine !== undefined) chain.add_affine(step.affine, Boolean(step.invert));
      else if (step?.warp !== undefined) chain.add_warp(bytes(step.warp), Boolean(step.invert));
      else throw new Error("Each transform step must provide an affine matrix or a warp field.");
    }
    const fixedBytes = harmonizeSform ? harmonizeNiftiSform(fixed) : bytes(fixed);
    const movingBytes = harmonizeSform ? harmonizeNiftiSform(moving) : bytes(moving);
    return chain.reslice(fixedBytes, movingBytes, mode, fill);
  } finally {
    chain.free();
  }
}

export function isGzip(value) {
  const input = bytes(value);
  return input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b;
}

async function gzipStream(value, Stream) {
  const reader = new Blob([bytes(value)]).stream().pipeThrough(new Stream("gzip")).getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function gunzip(value) {
  return isGzip(value) ? gzipStream(value, DecompressionStream) : bytes(value);
}

export function gzip(value) {
  return gzipStream(value, CompressionStream);
}
