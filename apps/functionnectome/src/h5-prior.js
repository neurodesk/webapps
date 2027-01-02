// Streaming reader for user-supplied Functionnectome regionwise HDF5 (.h5) priors.
// Uses h5wasm with WORKERFS mounting so multi-GB files are not copied into JS RAM,
// validates dataset compression filters (rejecting unsupported filters such as LZF),
// handles BigInt / int64 datasets safely, validates every dataset's shape and header affine,
// and parses Functionnectome's header attribute strictly without eval().

// HDF5 filter IDs built into h5wasm: 1=DEFLATE (gzip), 2=SHUFFLE, 3=FLETCHER32, 4=SZIP, 5=NBIT, 6=SCALEOFFSET.
// LZF (id 32000) is NOT compiled into h5wasm and silently returns corrupted bytes if read.
const SUPPORTED_H5_FILTERS = new Set([1, 2, 3]);

/**
 * Strictly parse Functionnectome's header2string() Python dict attribute without eval().
 * Extracts srow_x, srow_y, srow_z, and dim arrays if present.
 */
export function parsePythonHeaderDict(rawHeader) {
  const text = String(rawHeader || "");
  if (!text) return null;

  const extractArray = (key) => {
    const re = new RegExp(`['"]${key}['"]\\s*:\\s*(?:np\\.)?array\\(\\[([^\\]]+)\\]`);
    const match = text.match(re);
    if (!match) return null;
    const nums = match[1]
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((v) => Number.isFinite(v));
    return nums.length ? nums : null;
  };

  const srowX = extractArray("srow_x");
  const srowY = extractArray("srow_y");
  const srowZ = extractArray("srow_z");
  const dim = extractArray("dim");

  let affine = null;
  if (srowX?.length === 4 && srowY?.length === 4 && srowZ?.length === 4) {
    affine = [srowX, srowY, srowZ, [0, 0, 0, 1]];
  }

  return {
    affine,
    dims: dim && dim.length >= 4 ? [Math.round(dim[1]), Math.round(dim[2]), Math.round(dim[3])] : null,
  };
}

/**
 * Verify that an h5wasm dataset uses only compression filters supported by h5wasm
 * (specifically rejecting LZF, id 32000, which h5wasm cannot decompress).
 */
export function assertSupportedH5Filters(dataset, datasetName) {
  const filters = dataset?.filters;
  if (!Array.isArray(filters) || !filters.length) return;
  for (const filter of filters) {
    const id = Number(filter?.id);
    if (!SUPPORTED_H5_FILTERS.has(id)) {
      const label = filter?.name || (id === 32000 ? "lzf" : `filter ${id}`);
      throw new Error(
        `HDF5 dataset "${datasetName}" uses unsupported compression filter "${label}" (id ${id}). ` +
          "Browser HDF5 loading supports uncompressed or gzip-compressed datasets only. " +
          "Recompress the prior with gzip (e.g. Functionnectome's DecompressH5 / h5repack -f GZIP=4) before loading.",
      );
    }
  }
}

/**
 * Verify that an h5wasm dataset has the exact expected 3D shape [nx, ny, nz].
 */
export function assertDatasetShape(dataset, expectedDims, datasetName) {
  const shape = dataset?.shape;
  if (
    !Array.isArray(shape) ||
    shape.length !== 3 ||
    shape[0] !== expectedDims[0] ||
    shape[1] !== expectedDims[1] ||
    shape[2] !== expectedDims[2]
  ) {
    throw new Error(
      `HDF5 dataset "${datasetName}" has shape ${JSON.stringify(shape)}, expected [${expectedDims.join(", ")}].`,
    );
  }
}

/**
 * Convert a C-order (x, y, z) 3D typed array (including BigInt64Array / BigUint64Array) from HDF5
 * into NIfTI Fortran-order (x + y*nx + z*nx*ny) sparse indices and float32 weights.
 */
export function cOrderToFortranSparse(cArray, dims, { binary = false } = {}) {
  const [nx, ny, nz] = dims;
  const expected = nx * ny * nz;
  if (!cArray || cArray.length !== expected) {
    throw new Error(`HDF5 dataset length ${cArray?.length ?? 0} does not match shape ${dims.join("x")}.`);
  }
  const slice = nx * ny;
  let nnz = 0;
  for (let i = 0; i < cArray.length; i++) {
    if (Number(cArray[i]) !== 0) nnz++;
  }
  const indices = new Uint32Array(nnz);
  const weights = binary ? null : new Float32Array(nnz);
  let k = 0;
  let cIdx = 0;
  for (let x = 0; x < nx; x++) {
    for (let y = 0; y < ny; y++) {
      const xy = x + y * nx;
      for (let z = 0; z < nz; z++, cIdx++) {
        const num = Number(cArray[cIdx]);
        if (num !== 0) {
          indices[k] = xy + z * slice;
          if (!binary) {
            if (!Number.isFinite(num)) {
              throw new Error("HDF5 probability map contains non-finite values.");
            }
            weights[k] = Math.fround(num);
          }
          k++;
        }
      }
    }
  }
  return binary ? { indices } : { indices, weights };
}

/**
 * Load a user-supplied Functionnectome regionwise HDF5 (.h5) file via h5wasm + WORKERFS.
 */
export async function loadCustomH5Prior(file, { h5wasm, onProgress = null } = {}) {
  if (!h5wasm) throw new Error("h5wasm module is not available.");
  const { FS } = await h5wasm.ready;
  const mountDir = `/fx_h5_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  FS.mkdir(mountDir);
  let mounted = false;
  let h5file = null;

  try {
    if (typeof FS.filesystems?.WORKERFS !== "undefined" && typeof File !== "undefined" && file instanceof File) {
      FS.mount(FS.filesystems.WORKERFS, { files: [file] }, mountDir);
      mounted = true;
    } else {
      const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
      FS.writeFile(`${mountDir}/${file.name || "prior.h5"}`, bytes);
    }

    const fileName = file.name || "prior.h5";
    let rootKeys;
    try {
      h5file = new h5wasm.File(`${mountDir}/${fileName}`, "r");
      rootKeys = h5file.keys();
    } catch {
      throw new Error(`File "${fileName}" is not a readable HDF5 (.h5) prior file.`);
    }
    if (!rootKeys.includes("template") || !rootKeys.includes("tract_region") || !rootKeys.includes("mask_region")) {
      throw new Error(
        "HDF5 file is missing required Functionnectome regionwise groups (template, tract_region, mask_region). " +
          "Voxelwise-only HDF5 files are not supported in the browser.",
      );
    }

    const templateDs = h5file.get("template");
    assertSupportedH5Filters(templateDs, "template");
    const shape = templateDs.shape;
    if (!Array.isArray(shape) || shape.length !== 3) {
      throw new Error(`Expected 3D template dataset in HDF5, got shape ${JSON.stringify(shape)}.`);
    }
    const dims = [shape[0], shape[1], shape[2]];
    const [nx, ny, nz] = dims;
    const nvox = nx * ny * nz;
    const rawTemplate = templateDs.value;
    if (!rawTemplate || rawTemplate.length !== nvox) {
      throw new Error("Failed to read HDF5 template dataset.");
    }
    const templateMask = new Uint8Array(nvox);
    const slice = nx * ny;
    let cIdx = 0;
    for (let x = 0; x < nx; x++) {
      for (let y = 0; y < ny; y++) {
        const xy = x + y * nx;
        for (let z = 0; z < nz; z++, cIdx++) {
          if (Number(rawTemplate[cIdx]) !== 0) templateMask[xy + z * slice] = 1;
        }
      }
    }

    const tractGrp = h5file.get("tract_region");
    const maskGrp = h5file.get("mask_region");
    const headerAttr = tractGrp.attrs?.header?.value ?? templateDs.attrs?.header?.value;
    const parsedHdr = parsePythonHeaderDict(headerAttr);
    if (!parsedHdr?.affine) {
      throw new Error(
        "HDF5 prior is missing a valid NIfTI affine in tract_region.attrs['header'] (or template.attrs['header']).",
      );
    }
    const affine = parsedHdr.affine;

    const regionIds = tractGrp.keys().sort();
    if (regionIds.length === 0) {
      throw new Error("HDF5 tract_region group contains no regionwise probability maps.");
    }

    const maskKeys = new Set(maskGrp.keys());
    const regions = [];
    for (let i = 0; i < regionIds.length; i++) {
      const id = regionIds[i];
      if (!maskKeys.has(id)) continue;
      const pmapDs = tractGrp.get(id);
      const maskDs = maskGrp.get(id);
      assertSupportedH5Filters(pmapDs, `tract_region/${id}`);
      assertSupportedH5Filters(maskDs, `mask_region/${id}`);
      assertDatasetShape(pmapDs, dims, `tract_region/${id}`);
      assertDatasetShape(maskDs, dims, `mask_region/${id}`);

      const { indices: pmapIndices, weights: pmapWeights } = cOrderToFortranSparse(pmapDs.value, dims, {
        binary: false,
      });
      const { indices: maskIndices } = cOrderToFortranSparse(maskDs.value, dims, { binary: true });
      regions.push({
        id,
        label: id,
        maskIndices,
        pmapIndices,
        pmapWeights,
      });
      if (onProgress) onProgress((i + 1) / regionIds.length, `Reading HDF5 region ${i + 1}/${regionIds.length}…`);
    }

    if (!regions.length) {
      throw new Error("No matching region IDs found between tract_region and mask_region.");
    }

    return {
      name: `Custom HDF5 (${fileName}, ${regions.length} regions)`,
      shortName: fileName,
      dims,
      affine,
      templateMask,
      regions,
    };
  } finally {
    try {
      h5file?.close();
    } catch {
      // ignore close errors
    }
    try {
      if (mounted) FS.unmount(mountDir);
      else FS.unlink(`${mountDir}/${file.name || "prior.h5"}`);
      FS.rmdir(mountDir);
    } catch {
      // ignore cleanup errors
    }
  }
}
