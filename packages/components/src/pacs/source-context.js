// Shared SourceContext builder, strict classic single-frame DICOM assembly,
// and per-frame affine-to-source-plane validator for PACS workflows.
// See docs/architecture/pacs-transfer-protocol.md and issue #988.

import {
  extractMp2rageAscconvParams,
  parseDicomInstance,
  sha256Hex,
  toUint8Array,
} from './dicom-io.js';

export const DEFAULT_GEOMETRY_TOLERANCE_MM = 0.02;
export const DEFAULT_ORIENTATION_TOLERANCE = 1e-4;

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function sameOriginalAttributes(a, b) {
  return (a?.patientName || '') === (b?.patientName || '')
    && (a?.patientBirthDate || '') === (b?.patientBirthDate || '')
    && (a?.patientSex || '') === (b?.patientSex || '')
    && (a?.accessionNumber || '') === (b?.accessionNumber || '');
}

/** Invert a row-major 4x4 affine matrix (last row [0,0,0,1]). Throws if singular. */
export function invertAffine4x4(m) {
  const a00 = m[0]; const a01 = m[1]; const a02 = m[2]; const t0 = m[3];
  const a10 = m[4]; const a11 = m[5]; const a12 = m[6]; const t1 = m[7];
  const a20 = m[8]; const a21 = m[9]; const a22 = m[10]; const t2 = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error('Volume affine is singular and cannot be inverted');
  }
  const invDet = 1 / det;
  const i00 = c00 * invDet;
  const i01 = (-(a01 * a22 - a02 * a21)) * invDet;
  const i02 = (a01 * a12 - a02 * a11) * invDet;
  const i10 = c01 * invDet;
  const i11 = (a00 * a22 - a02 * a20) * invDet;
  const i12 = (-(a00 * a12 - a02 * a10)) * invDet;
  const i20 = c02 * invDet;
  const i21 = (-(a00 * a21 - a01 * a20)) * invDet;
  const i22 = (a00 * a11 - a01 * a10) * invDet;

  return [
    i00, i01, i02, -(i00 * t0 + i01 * t1 + i02 * t2),
    i10, i11, i12, -(i10 * t0 + i11 * t1 + i12 * t2),
    i20, i21, i22, -(i20 * t0 + i21 * t1 + i22 * t2),
    0, 0, 0, 1,
  ];
}

export function applyAffinePoint(m, p) {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

/** Validate orthonormal ImageOrientationPatient and return { row, col, normal }. */
export function validateOrientation(iop, tol = DEFAULT_ORIENTATION_TOLERANCE) {
  if (!Array.isArray(iop) || iop.length !== 6 || !iop.every(Number.isFinite)) {
    throw new Error('Missing or non-finite ImageOrientationPatient');
  }
  const row = [iop[0], iop[1], iop[2]];
  const col = [iop[3], iop[4], iop[5]];
  const rLen = norm3(row);
  const cLen = norm3(col);
  if (Math.abs(rLen - 1) > tol || Math.abs(cLen - 1) > tol) {
    throw new Error('ImageOrientationPatient row/column vectors are not unit length');
  }
  if (Math.abs(dot3(row, col)) > tol) {
    throw new Error('ImageOrientationPatient row and column vectors are not orthogonal');
  }
  const normal = cross3(row, col);
  const nLen = norm3(normal);
  if (Math.abs(nLen - 1) > tol) {
    throw new Error('ImageOrientationPatient cross-product normal is degenerate');
  }
  return { row, col, normal };
}

/**
 * Strictly assemble and validate one classic single-frame DICOM series from its
 * raw instance bytes. Fails on ANY unreadable instance, mixed series/patient,
 * inconsistent frame geometry, missing interior slice, or incomplete echoes.
 */
export async function assembleValidatedSeries(rawInstances, {
  expectedSeriesUid = null,
  expectedSopUids = null,
  expectedIdentity = null,
  maxVolumes = null,
  geometryToleranceMm = DEFAULT_GEOMETRY_TOLERANCE_MM,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
} = {}) {
  if (!Array.isArray(rawInstances) || rawInstances.length === 0) {
    throw new Error('Cannot assemble an empty DICOM series');
  }

  const parsedEntries = [];
  const seenSops = new Set();

  for (let idx = 0; idx < rawInstances.length; idx += 1) {
    const raw = toUint8Array(rawInstances[idx]);
    let parsed;
    try {
      parsed = parseDicomInstance(raw);
    } catch (error) {
      throw new Error(`Unreadable DICOM instance at index ${idx}: ${error.message}`);
    }
    if (seenSops.has(parsed.sopInstanceUid)) {
      throw new Error(`Duplicate SOPInstanceUID '${parsed.sopInstanceUid}' in series`);
    }
    seenSops.add(parsed.sopInstanceUid);

    if (expectedSeriesUid && parsed.seriesInstanceUid !== expectedSeriesUid) {
      throw new Error(`Instance SeriesInstanceUID '${parsed.seriesInstanceUid}' does not match expected '${expectedSeriesUid}'`);
    }
    if (!parsed.imagePositionPatient || !parsed.imageOrientationPatient || !parsed.pixelSpacing) {
      throw new Error(`Instance '${parsed.sopInstanceUid}' is missing required ImagePlane geometry (IPP/IOP/PixelSpacing)`);
    }
    if (!parsed.frameOfReferenceUid) {
      throw new Error(`Instance '${parsed.sopInstanceUid}' is missing FrameOfReferenceUID`);
    }

    const hash = await sha256Hex(raw);
    parsedEntries.push({ parsed, sha256: hash, bytesLength: raw.length });
  }

  // Verify exact expected SOP inventory when provided by the gateway manifest.
  if (Array.isArray(expectedSopUids)) {
    const expectedSorted = [...expectedSopUids].sort();
    const receivedSorted = [...seenSops].sort();
    if (expectedSorted.length !== receivedSorted.length
      || expectedSorted.some((uid, i) => uid !== receivedSorted[i])) {
      throw new Error(
        `Retrieved SOP inventory (${receivedSorted.length}) does not match expected frozen inventory (${expectedSorted.length})`,
      );
    }
  }

  const ref = parsedEntries[0].parsed;
  const refBasis = validateOrientation(ref.imageOrientationPatient, orientationTolerance);
  const identity = expectedIdentity || {
    patientId: ref.patientId,
    issuerOfPatientId: ref.issuerOfPatientId,
    studyInstanceUid: ref.studyInstanceUid,
    originalAttributes: { ...ref.originalAttributes },
  };

  for (const { parsed } of parsedEntries) {
    if (parsed.seriesInstanceUid !== ref.seriesInstanceUid) {
      throw new Error('Mixed SeriesInstanceUID values within one series');
    }
    if (
      parsed.studyInstanceUid !== identity.studyInstanceUid
      || parsed.patientId !== identity.patientId
      || parsed.issuerOfPatientId !== identity.issuerOfPatientId
      || !sameOriginalAttributes(parsed.originalAttributes, identity.originalAttributes)
    ) {
      throw new Error('Mixed patient or study identity detected across DICOM instances');
    }
    if (parsed.frameOfReferenceUid !== ref.frameOfReferenceUid) {
      throw new Error('Inconsistent FrameOfReferenceUID across slices in one series');
    }
    if (parsed.rows !== ref.rows || parsed.columns !== ref.columns) {
      throw new Error('Inconsistent slice Rows/Columns within series');
    }
    if (
      Math.abs(parsed.pixelSpacing[0] - ref.pixelSpacing[0]) > 1e-4
      || Math.abs(parsed.pixelSpacing[1] - ref.pixelSpacing[1]) > 1e-4
    ) {
      throw new Error('Inconsistent PixelSpacing across slices in series');
    }
    validateOrientation(parsed.imageOrientationPatient, orientationTolerance);
    for (let i = 0; i < 6; i += 1) {
      if (Math.abs(parsed.imageOrientationPatient[i] - ref.imageOrientationPatient[i]) > orientationTolerance) {
        throw new Error('Inconsistent ImageOrientationPatient across slices in series');
      }
    }
  }

  // Group slices along slice normal projection (supports multi-echo SA2RAGE where nt === 2).
  const projOf = p => dot3(p.imagePositionPatient, refBasis.normal);
  const groups = new Map();
  for (const entry of parsedEntries) {
    const key = Math.round(projOf(entry.parsed) * 1000);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const sortedKeys = [...groups.keys()].sort((a, b) => a - b);
  const nz = sortedKeys.length;

  for (const key of sortedKeys) {
    groups.get(key).sort((a, b) => (
      ((a.parsed.echoNumber ?? 0) - (b.parsed.echoNumber ?? 0))
      || ((a.parsed.acquisitionNumber ?? 0) - (b.parsed.acquisitionNumber ?? 0))
      || ((a.parsed.instanceNumber ?? 0) - (b.parsed.instanceNumber ?? 0))
      || a.parsed.sopInstanceUid.localeCompare(b.parsed.sopInstanceUid)
    ));
  }

  const nt = groups.get(sortedKeys[0]).length;
  if (maxVolumes != null && nt > maxVolumes) {
    throw new Error(`Series has ${nt} volumes/echoes per slice position, exceeding maximum allowed (${maxVolumes})`);
  }
  const echoInventoryKey = parsed => (
    parsed.echoNumber != null || parsed.acquisitionNumber != null
      ? `${parsed.echoNumber ?? ''}:${parsed.acquisitionNumber ?? ''}`
      : null
  );
  let refEchoInventory = null;
  let refSingleEcho = undefined;
  for (const key of sortedKeys) {
    const grp = groups.get(key);
    if (grp.length !== nt) {
      throw new Error('Inconsistent frame count across slice positions (missing echo or duplicate slice)');
    }
    if (nt > 1) {
      const inv = grp.map(e => echoInventoryKey(e.parsed));
      if (inv.some(v => v === null)) {
        throw new Error('Duplicate slices at the same position without distinguishing EchoNumber or AcquisitionNumber');
      }
      if (new Set(inv).size !== inv.length) {
        throw new Error('Duplicate same-position/same-echo DICOM instances detected');
      }
      const sig = inv.join('|');
      if (refEchoInventory === null) {
        refEchoInventory = sig;
      } else if (sig !== refEchoInventory) {
        throw new Error(`Inconsistent echo/acquisition inventory across slice positions ('${sig}' vs '${refEchoInventory}')`);
      }
    } else {
      const echoNum = grp[0].parsed.echoNumber;
      if (refSingleEcho === undefined) {
        refSingleEcho = echoNum;
      } else if (echoNum !== refSingleEcho) {
        throw new Error(
          `Inconsistent EchoNumber across single-volume slices (${echoNum ?? 'unset'} vs ${refSingleEcho ?? 'unset'})`,
        );
      }
    }
  }

  const firstSlice = groups.get(sortedKeys[0])[0].parsed;
  const lastSlice = groups.get(sortedKeys[nz - 1])[0].parsed;
  const firstProj = projOf(firstSlice);
  const lastProj = projOf(lastSlice);
  const sliceSpacing = nz > 1
    ? (lastProj - firstProj) / (nz - 1)
    : (firstSlice.spacingBetweenSlices || firstSlice.sliceThickness || 1.0);

  if (!Number.isFinite(sliceSpacing) || sliceSpacing <= 0) {
    throw new Error('Invalid or zero slice spacing in DICOM series');
  }
  if (nz > 1 && firstSlice.spacingBetweenSlices != null && firstSlice.spacingBetweenSlices > 0) {
    const declaredTol = Math.max(geometryToleranceMm, 0.05 * firstSlice.spacingBetweenSlices);
    if (Math.abs(sliceSpacing - firstSlice.spacingBetweenSlices) > declaredTol) {
      throw new Error(
        `Measured DICOM slice spacing (${sliceSpacing.toFixed(4)} mm) disagrees with declared SpacingBetweenSlices (${firstSlice.spacingBetweenSlices} mm); possible uniformly missing slices`,
      );
    }
  }

  const spacingTol = Math.min(geometryToleranceMm, 0.05 * sliceSpacing);
  const firstIpp = firstSlice.imagePositionPatient;

  // Validate EVERY slice's longitudinal AND lateral position against the uniform rectilinear grid.
  for (let k = 0; k < nz; k += 1) {
    const expectedProj = firstProj + k * sliceSpacing;
    const expectedIpp = [
      firstIpp[0] + refBasis.normal[0] * k * sliceSpacing,
      firstIpp[1] + refBasis.normal[1] * k * sliceSpacing,
      firstIpp[2] + refBasis.normal[2] * k * sliceSpacing,
    ];
    for (const { parsed } of groups.get(sortedKeys[k])) {
      const pDiff = projOf(parsed) - expectedProj;
      if (!Number.isFinite(pDiff) || Math.abs(pDiff) > spacingTol) {
        throw new Error(`DICOM slice positions are not uniformly spaced at slice ${k} (possible missing interior slice)`);
      }
      const dx = parsed.imagePositionPatient[0] - expectedIpp[0];
      const dy = parsed.imagePositionPatient[1] - expectedIpp[1];
      const dz = parsed.imagePositionPatient[2] - expectedIpp[2];
      const lateralErr = Math.hypot(dx, dy, dz);
      // Allow slightly larger Euclidean tolerance for 3-coordinate rounding (sqrt(3)*0.005 + tol).
      if (lateralErr > Math.max(geometryToleranceMm * 1.5, spacingTol * 2)) {
        throw new Error(`Unsupported sheared/gantry-tilted or laterally shifted DICOM stack at slice ${k} (error ${lateralErr.toFixed(4)} mm)`);
      }
    }
  }

  const nx = ref.columns;
  const ny = ref.rows;
  const data = new Float32Array(nx * ny * nz * nt);
  const slices = [];
  const frames = [];

  for (let k = 0; k < nz; k += 1) {
    const grp = groups.get(sortedKeys[k]);
    const sliceFrames = [];
    for (let t = 0; t < nt; t += 1) {
      const { parsed, sha256, bytesLength } = grp[t];
      const base = nx * ny * (k + nz * t);
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          data[base + i + nx * j] = parsed.pixels[j * nx + i];
        }
      }
      const frameRec = {
        k,
        t,
        echoNumber: parsed.echoNumber,
        acquisitionNumber: parsed.acquisitionNumber,
        sopClassUid: parsed.sopClassUid,
        sopInstanceUid: parsed.sopInstanceUid,
        frameNumber: 1,
        instanceNumber: parsed.instanceNumber ?? (k + 1),
        sha256,
        bytes: bytesLength,
        rows: parsed.rows,
        columns: parsed.columns,
        pixelSpacing: [...parsed.pixelSpacing],
        imagePositionPatient: [...parsed.imagePositionPatient],
        imageOrientationPatient: [...parsed.imageOrientationPatient],
        sliceThickness: parsed.sliceThickness,
        spacingBetweenSlices: parsed.spacingBetweenSlices ?? sliceSpacing,
        sliceLocation: parsed.sliceLocation,
        frameOfReferenceUid: parsed.frameOfReferenceUid,
        positionReferenceIndicator: parsed.positionReferenceIndicator,
        patientPosition: parsed.patientPosition,
        studyDate: parsed.studyDate,
        studyTime: parsed.studyTime,
        studyDescription: parsed.studyDescription,
        studyId: parsed.studyId,
        referringPhysicianName: parsed.referringPhysicianName,
        manufacturer: parsed.manufacturer,
        manufacturerModelName: parsed.manufacturerModelName,
        scanningSequence: parsed.scanningSequence,
        sequenceVariant: parsed.sequenceVariant,
        scanOptions: parsed.scanOptions,
        mrAcquisitionType: parsed.mrAcquisitionType,
        repetitionTime: parsed.repetitionTime,
        echoTime: parsed.echoTime,
        inversionTime: parsed.inversionTime,
        echoTrainLength: parsed.echoTrainLength,
        flipAngle: parsed.flipAngle,
        specificCharacterSet: parsed.specificCharacterSet,
      };
      frames.push(frameRec);
      sliceFrames.push(frameRec);
    }
    slices.push({
      ...sliceFrames[0],
      frames: sliceFrames,
    });
  }

  const colSp = ref.pixelSpacing[1]; // spacing along column index i (row direction cosine)
  const rowSp = ref.pixelSpacing[0]; // spacing along row index j (col direction cosine)
  // Row-major 4x4 RAS affine (LPS negated in x and y).
  const affine = Float32Array.from([
    -(refBasis.row[0] * colSp), -(refBasis.col[0] * rowSp), -(refBasis.normal[0] * sliceSpacing), -firstIpp[0],
    -(refBasis.row[1] * colSp), -(refBasis.col[1] * rowSp), -(refBasis.normal[1] * sliceSpacing), -firstIpp[1],
    refBasis.row[2] * colSp, refBasis.col[2] * rowSp, refBasis.normal[2] * sliceSpacing, firstIpp[2],
    0, 0, 0, 1,
  ]);

  const ascconvParams = parsedEntries.reduce((found, e) => found || extractMp2rageAscconvParams(e.parsed.ascconv), null);

  return {
    data,
    dims: nt > 1 ? [nx, ny, nz, nt] : [nx, ny, nz],
    affine,
    seriesInstanceUid: ref.seriesInstanceUid,
    seriesDescription: ref.seriesDescription,
    seriesNumber: ref.seriesNumber,
    imageType: ref.imageType.join('\\'),
    modality: ref.modality,
    frameOfReferenceUid: ref.frameOfReferenceUid,
    sliceSpacing,
    slices,
    frames,
    allSopInstanceUids: [...seenSops].sort(),
    ascconvParams,
    identity,
  };
}

const DEFAULT_ROLE_MAX_VOLUMES = Object.freeze({
  uni: 1,
  inv1: 1,
  inv2: 1,
  b1: 1,
});

/**
 * Build a validated shared SourceContext from a ready gateway retrieval manifest
 * and the actual retrieved DICOM bytes per role. Keeps same-grid series distinct.
 */
export async function buildSourceContext({
  retrieval,
  roleSeriesBytes,
  roleMaxVolumes = DEFAULT_ROLE_MAX_VOLUMES,
  geometryToleranceMm = DEFAULT_GEOMETRY_TOLERANCE_MM,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
}) {
  if (!retrieval || retrieval.status !== 'ready' || !retrieval.manifest) {
    throw new Error('SourceContext requires a ready PACS retrieval with a validated manifest');
  }
  const manifest = retrieval.manifest;
  const expectedIdentity = {
    patientId: manifest.patientId,
    issuerOfPatientId: manifest.issuerOfPatientId || '',
    studyInstanceUid: manifest.studyInstanceUid,
    originalAttributes: {
      patientName: manifest.originalAttributes?.patientName || '',
      patientBirthDate: manifest.originalAttributes?.patientBirthDate || '',
      patientSex: manifest.originalAttributes?.patientSex || '',
      accessionNumber: manifest.originalAttributes?.accessionNumber || '',
    },
  };

  const roles = {};
  const seenSeriesUids = new Map();

  for (const input of manifest.inputs) {
    const rawList = roleSeriesBytes?.[input.role];
    if (!Array.isArray(rawList) || rawList.length === 0) {
      throw new Error(`Missing retrieved DICOM bytes for role '${input.role}'`);
    }
    if (seenSeriesUids.has(input.seriesInstanceUid)) {
      throw new Error(
        `Ambiguous role mapping: roles '${seenSeriesUids.get(input.seriesInstanceUid)}' and '${input.role}' point to the same SeriesInstanceUID`,
      );
    }
    seenSeriesUids.set(input.seriesInstanceUid, input.role);

    const maxVolumes = roleMaxVolumes && Object.prototype.hasOwnProperty.call(roleMaxVolumes, input.role)
      ? roleMaxVolumes[input.role]
      : null;

    const assembled = await assembleValidatedSeries(rawList, {
      expectedSeriesUid: input.seriesInstanceUid,
      expectedSopUids: input.expectedSopInstanceUids,
      expectedIdentity,
      maxVolumes,
      geometryToleranceMm,
      orientationTolerance,
    });

    // Verify per-object SHA-256 matches the gateway manifest records for EVERY frame/echo.
    const manifestHashBySop = new Map(input.objects.map(o => [o.sopInstanceUid, o.sha256]));
    if (assembled.frames.length !== input.objects.length) {
      throw new Error(
        `Role '${input.role}' assembled ${assembled.frames.length} frames, but gateway manifest lists ${input.objects.length} objects`,
      );
    }
    for (const f of assembled.frames) {
      if (!manifestHashBySop.has(f.sopInstanceUid)) {
        throw new Error(`Retrieved instance '${f.sopInstanceUid}' is absent from gateway manifest`);
      }
      const expectedHash = manifestHashBySop.get(f.sopInstanceUid);
      if (expectedHash && expectedHash !== f.sha256) {
        throw new Error(`Retrieved instance '${f.sopInstanceUid}' SHA-256 differs from gateway manifest`);
      }
    }

    roles[input.role] = {
      role: input.role,
      ...assembled,
      expectedSopInstanceUids: [...input.expectedSopInstanceUids],
    };
  }

  return {
    retrievalId: manifest.retrievalId,
    manifestDigest: manifest.manifestDigest,
    nodeId: manifest.nodeId,
    profileRevision: manifest.profileRevision,
    destinationIdentity: manifest.destinationIdentity,
    expiresAt: retrieval.expiresAt,
    ...expectedIdentity,
    roles,
  };
}

/**
 * Validate and map every source slice of `spatialReferenceRole` onto an exact,
 * bijective 2D voxel plane of a result volume using the result's 4x4 RAS affine.
 *
 * Supports arbitrary axis permutations, flips, and reversed slice orders when
 * accurately described by `affine`. Rejects incompatible dimensions, sheared or
 * rotated resamplings, shifted origins, and missing/duplicate planes.
 */
export function mapVolumeToSourcePlanes({
  dims,
  affine,
  sourceContext,
  spatialReferenceRole,
  geometryToleranceMm = 0.05,
  orientationTolerance = DEFAULT_ORIENTATION_TOLERANCE,
}) {
  if (!sourceContext?.roles?.[spatialReferenceRole]) {
    throw new Error(`Spatial reference role '${spatialReferenceRole}' is missing from SourceContext`);
  }
  if (!Array.isArray(dims) && !(dims instanceof Uint32Array)) {
    throw new Error('Result dimensions [nx, ny, nz] are required');
  }
  const rx = Number(dims[0]);
  const ry = Number(dims[1]);
  const rz = Number(dims[2]);
  if (!Number.isInteger(rx) || !Number.isInteger(ry) || !Number.isInteger(rz) || rx <= 0 || ry <= 0 || rz <= 0) {
    throw new Error(`Invalid result volume dimensions [${dims.join(', ')}]`);
  }
  if (!affine || affine.length !== 16) {
    throw new Error('A 4x4 row-major RAS result affine (length 16) is required');
  }
  const affArr = Array.from(affine, Number);
  if (!affArr.every(Number.isFinite)) {
    throw new Error('Result affine contains non-finite values');
  }

  const invAff = invertAffine4x4(affArr);
  const resDims = [rx, ry, rz];
  // Voxel size along each result axis (mm).
  const resVoxelSize = [
    Math.hypot(affArr[0], affArr[4], affArr[8]),
    Math.hypot(affArr[1], affArr[5], affArr[9]),
    Math.hypot(affArr[2], affArr[6], affArr[10]),
  ];

  const refSeries = sourceContext.roles[spatialReferenceRole];
  const sourceSlices = refSeries.slices;
  if (!sourceSlices.length) {
    throw new Error('Spatial reference series contains no validated source slices');
  }

  const pickCardinalAxis = (vec, label) => {
    let bestAxis = -1;
    let bestAbs = 0;
    for (let a = 0; a < 3; a += 1) {
      const av = Math.abs(vec[a]);
      if (av > bestAbs) {
        bestAbs = av;
        bestAxis = a;
      }
    }
    if (bestAxis < 0 || Math.abs(bestAbs - 1) > orientationTolerance * 10) {
      throw new Error(`Result affine does not align cleanly with source ${label} axis (step [${vec.map(v => v.toFixed(4)).join(', ')}])`);
    }
    for (let a = 0; a < 3; a += 1) {
      if (a !== bestAxis && Math.abs(vec[a]) > orientationTolerance * 10) {
        throw new Error(`Result affine introduces unsupported shear/rotation along source ${label} axis`);
      }
    }
    return { axis: bestAxis, sign: vec[bestAxis] > 0 ? 1 : -1 };
  };

  const usedSliceIndices = new Set();
  const planes = [];
  let commonSliceAxis = null;

  for (let slot = 0; slot < sourceSlices.length; slot += 1) {
    const s = sourceSlices[slot];
    const { row, col } = validateOrientation(s.imageOrientationPatient, orientationTolerance);
    const colSp = s.pixelSpacing[1];
    const rowSp = s.pixelSpacing[0];
    // Source slice origin & unit pixel step vectors in RAS (LPS with negated x, y).
    const p0Ras = [-s.imagePositionPatient[0], -s.imagePositionPatient[1], s.imagePositionPatient[2]];
    const vColRas = [-row[0] * colSp, -row[1] * colSp, row[2] * colSp];
    const vRowRas = [-col[0] * rowSp, -col[1] * rowSp, col[2] * rowSp];

    const u0 = applyAffinePoint(invAff, p0Ras);
    const uCol = applyAffinePoint(invAff, [p0Ras[0] + vColRas[0], p0Ras[1] + vColRas[1], p0Ras[2] + vColRas[2]]);
    const uRow = applyAffinePoint(invAff, [p0Ras[0] + vRowRas[0], p0Ras[1] + vRowRas[1], p0Ras[2] + vRowRas[2]]);

    const dCol = [uCol[0] - u0[0], uCol[1] - u0[1], uCol[2] - u0[2]];
    const dRow = [uRow[0] - u0[0], uRow[1] - u0[1], uRow[2] - u0[2]];

    const colMap = pickCardinalAxis(dCol, 'column');
    const rowMap = pickCardinalAxis(dRow, 'row');
    if (colMap.axis === rowMap.axis) {
      throw new Error('Degenerate affine maps source row and column to the same result axis');
    }
    const sliceAxis = 3 - colMap.axis - rowMap.axis;
    if (commonSliceAxis === null) commonSliceAxis = sliceAxis;
    else if (commonSliceAxis !== sliceAxis) {
      throw new Error('Inconsistent slice axis mapping across source frames');
    }

    if (resDims[colMap.axis] !== s.columns || resDims[rowMap.axis] !== s.rows) {
      throw new Error(
        `Incompatible result dimensions [${resDims.join('x')}] for source frame ${s.columns}x${s.rows} (mapped axes ${colMap.axis},${rowMap.axis})`,
      );
    }

    const originVoxel = [Math.round(u0[0]), Math.round(u0[1]), Math.round(u0[2])];
    for (let a = 0; a < 3; a += 1) {
      const mmErr = Math.abs(u0[a] - originVoxel[a]) * resVoxelSize[a];
      if (mmErr > geometryToleranceMm) {
        throw new Error(`Source frame ${slot} origin diverges from result voxel grid by ${mmErr.toFixed(4)} mm`);
      }
    }

    const sliceIndex = originVoxel[sliceAxis];
    if (sliceIndex < 0 || sliceIndex >= resDims[sliceAxis]) {
      throw new Error(`Source frame ${slot} maps out of result bounds along slice axis ${sliceAxis}`);
    }
    if (usedSliceIndices.has(sliceIndex)) {
      throw new Error(`Multiple source frames map to the same result plane index ${sliceIndex}`);
    }
    usedSliceIndices.add(sliceIndex);

    // Check all 4 corners in-bounds AND physical RAS round-trip accuracy!
    const corners = [
      [0, 0],
      [s.columns - 1, 0],
      [0, s.rows - 1],
      [s.columns - 1, s.rows - 1],
    ];
    for (const [ci, rj] of corners) {
      const vox = [...originVoxel];
      vox[colMap.axis] += colMap.sign * ci;
      vox[rowMap.axis] += rowMap.sign * rj;
      if (vox[0] < 0 || vox[0] >= rx || vox[1] < 0 || vox[1] >= ry || vox[2] < 0 || vox[2] >= rz) {
        throw new Error(`Source frame ${slot} corner (${ci},${rj}) maps outside result volume bounds`);
      }
      const resRas = applyAffinePoint(affArr, vox);
      const srcRas = [
        p0Ras[0] + vColRas[0] * ci + vRowRas[0] * rj,
        p0Ras[1] + vColRas[1] * ci + vRowRas[1] * rj,
        p0Ras[2] + vColRas[2] * ci + vRowRas[2] * rj,
      ];
      const err = Math.hypot(resRas[0] - srcRas[0], resRas[1] - srcRas[1], resRas[2] - srcRas[2]);
      if (err > geometryToleranceMm) {
        throw new Error(`Source frame ${slot} physical corner error ${err.toFixed(4)} mm exceeds tolerance ${geometryToleranceMm} mm`);
      }
    }

    planes.push({
      slot,
      sourceSlice: s,
      originVoxel,
      colAxis: colMap.axis,
      colSign: colMap.sign,
      rowAxis: rowMap.axis,
      rowSign: rowMap.sign,
      sliceAxis,
      sliceIndex,
    });
  }

  if (resDims[commonSliceAxis] !== sourceSlices.length) {
    throw new Error(
      `Result slice count (${resDims[commonSliceAxis]}) does not match spatial reference slice count (${sourceSlices.length})`,
    );
  }

  return {
    spatialReferenceRole,
    dims: [rx, ry, rz],
    sliceAxis: commonSliceAxis,
    planes,
  };
}

/** Extract one mapped 2D plane (row-major, length rows*columns) from a flat i-fastest 3D volume. */
export function extractMappedPlane(data, dims, plane) {
  const nx = dims[0];
  const ny = dims[1];
  const { rows, columns } = plane.sourceSlice;
  const out = new Float64Array(rows * columns);
  const vox = [0, 0, 0];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < columns; c += 1) {
      vox[0] = plane.originVoxel[0];
      vox[1] = plane.originVoxel[1];
      vox[2] = plane.originVoxel[2];
      vox[plane.colAxis] += plane.colSign * c;
      vox[plane.rowAxis] += plane.rowSign * r;
      out[r * columns + c] = data[vox[0] + nx * (vox[1] + ny * vox[2])];
    }
  }
  return out;
}
