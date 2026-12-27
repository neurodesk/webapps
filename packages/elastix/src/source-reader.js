import { parseNifti1Header, prepareNiftiForItk } from "@neurodesk/registration/nifti";
import { decodeNiftiBuffer, isGzipped } from "@neurodesk/webapp-components/file-io/nifti";
import { chooseLevel, classifySource, urlName, zarrFolderEntries } from "./sources.js";
import { normalizeSpatialUnits } from "./outputs.js";

/** Keep the viewer and ITK on the same grid without modifying the source file. */
export async function readNiftiForElastix(file, readImage, signal) {
  const raw = await file.arrayBuffer();
  signal?.throwIfAborted();
  // Inspect only the header for ordinary images. Leave native 2D and other formats to ITK.
  const prefix = await decodeNiftiBuffer(raw, { maxBytes: 348 });
  const header = parseNifti1Header(new Uint8Array(prefix, 0, Math.min(348, prefix.byteLength)));
  let data = new Uint8Array(raw);
  let displayFile = file;
  let detail = "";
  if (header && header.dims[0] >= 3) {
    const result = prepareNiftiForItk(header.bytes, { sanitizeNonFinite: false });
    if (result.harmonized || result.shearedWithQform) {
      // A replacement header needs an uncompressed copy. Stay within signed wasm32 byte offsets.
      const decoded = await decodeNiftiBuffer(raw, { maxBytes: 2 ** 31 });
      if (decoded.byteLength >= 2 ** 31) throw new Error("NIfTI exceeds the 2 GiB limit. Crop or downsample it first.");
      data = new Uint8Array(decoded);
      if (result.harmonized) {
        data.set(result.bytes);
        detail = " · qform aligned to sform";
      } else {
        // NiiVue would otherwise display the shear that ITK discards.
        new DataView(decoded).setInt16(254, 0, header.littleEndian);
        detail = " · sheared sform, using qform for display and registration";
      }
      displayFile = new File([data], file.name.replace(/\.gz$/i, ""));
    }
  }
  signal?.throwIfAborted();
  const path = isGzipped(data) ? "input.nii.gz" : "input.nii";
  try {
    const image = await readImage({ path, data });
    return { image, displayFile, detail };
  } catch (error) {
    if (typeof error !== "number") throw error;
    throw new Error("ITK could not read the NIfTI image. Check the header and re-export the image.");
  }
}

// The readers without a signal option can finish decoding after cancellation.
// Guard their store calls and every async stage before preparing the display copy.
export function cancellableStore(store, signal) {
  if (!signal) return store;
  const wrapped = {};
  for (const method of ["get", "getRange", "has"]) {
    if (typeof store[method] !== "function") continue;
    wrapped[method] = async (...args) => {
      signal?.throwIfAborted();
      const optionsIndex = method === "getRange" ? 2 : 1;
      args[optionsIndex] = { ...args[optionsIndex], signal };
      const value = await store[method](...args);
      signal?.throwIfAborted();
      return value;
    };
  }
  return wrapped;
}

/** Browser dependencies are injected so deferred readers exercise the production IO path in Node. */
export function createSourceReader({ fromOmeZarr, ngffImageToItkImage, TiffStore, ZipFileStore, FetchStore,
  prepared, readNiftiFile, readItkFile }) {
  // Zip archives may wrap the OME-Zarr root in a folder; read below it.
  function stripZarrPrefix(entries) {
    const root = Object.keys(entries)
      .filter((key) => /(^|\/)(zarr\.json|\.zattrs)$/.test(key))
      .sort((a, b) => a.length - b.length)[0];
    const prefix = root ? root.slice(0, root.lastIndexOf("/") + 1) : "";
    if (!prefix) return entries;
    return Object.fromEntries(Object.entries(entries)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, entry]) => [key.slice(prefix.length), entry]));
  }

  function folderStore(entries) {
    return {
      async get(key) {
        const file = entries.get(key.replace(/^\//, ""));
        return file ? new Uint8Array(await file.arrayBuffer()) : undefined;
      },
    };
  }

  // bioformats2raw layouts hold the image one group below the root.
  async function readMultiscales(store, options = {}, signal) {
    try {
      return await fromOmeZarr(store, options);
    } catch (error) {
      signal?.throwIfAborted();
      try {
        return await fromOmeZarr(store, { ...options, path: "0" });
      } catch {
        signal?.throwIfAborted();
        throw error;
      }
    }
  }

  async function readOmeZarr(store, name, kind, options, signal) {
    signal?.throwIfAborted();
    const tiffMetadataForLevel = store.tiffMetadataForLevel;
    store = cancellableStore(store, signal);
    const multiscales = await readMultiscales(store, options, signal);
    signal?.throwIfAborted();
    const { image: level, level: index } = chooseLevel(multiscales.images);
    const image = await ngffImageToItkImage(level, { tIndex: 0, cIndex: 0 });
    const tiffMetadata = await tiffMetadataForLevel?.(index);
    signal?.throwIfAborted();
    const count = multiscales.images.length;
    return {
      ...await prepared(image, name, kind, null, tiffMetadata?.selectionNote ?? ` · pyramid level ${index + 1} of ${count}`, signal),
      spatialUnits: normalizeSpatialUnits(level.axesUnits),
      ...(tiffMetadata && { tiffMetadata }),
    };
  }

  async function fetchFile(url, signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`${urlName(url)} returned HTTP ${response.status}.`);
    const blob = await response.blob();
    signal?.throwIfAborted();
    return new File([blob], urlName(url));
  }

  /** Read any source except NIfTI/DICOM files: ITK formats, OME-Zarr or TIFF, local or by URL. */
  async function readSource(source, { signal } = {}) {
    signal?.throwIfAborted();
    const kind = classifySource(source);
    const name = typeof source === "string" ? urlName(source) : source[0].name;
    switch (kind) {
      case "file-url": {
        const file = await fetchFile(source, signal);
        return /\.nii(\.gz)?$/i.test(file.name) ? readNiftiFile(file, { signal }) : readSource([file], { signal });
      }
      case "itk": {
        const { image } = await readItkFile(source[0], signal);
        signal?.throwIfAborted();
        return prepared(image, name, kind, null, "", signal);
      }
      case "tiff":
        return readOmeZarr(await TiffStore.fromBlob(source[0]), name, kind, { version: "0.5" }, signal);
      case "tiff-url":
        return readOmeZarr(await TiffStore.fromUrl(source), name, kind, { version: "0.5" }, signal);
      case "ozx":
        return readOmeZarr(ZipFileStore.fromBlob(source[0], { transformEntries: stripZarrPrefix }), name, kind, undefined, signal);
      case "ozx-url":
        return readOmeZarr(ZipFileStore.fromUrl(source, { transformEntries: stripZarrPrefix, overrides: { signal } }), name, kind, undefined, signal);
      case "zarr-folder": {
        const { root, entries } = zarrFolderEntries(source);
        return readOmeZarr(folderStore(entries), root.split("/").filter(Boolean).pop(), kind, undefined, signal);
      }
      case "zarr-url":
        return readOmeZarr(new FetchStore(source, { overrides: { signal } }), name, kind, undefined, signal);
      default:
        throw new Error("Read NIfTI and DICOM files with readNiftiFile.");
    }
  }
  return readSource;
}
