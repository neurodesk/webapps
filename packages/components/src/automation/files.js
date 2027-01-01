import { sha256, sha256File } from '../file-io/hash.js';
export { sha256, sha256File } from '../file-io/hash.js';

export async function describeFile(file, signal) {
  signal?.throwIfAborted();
  return { filename: file.name, bytes: file.size, sha256: await sha256File(file, signal) };
}

// Select the report shape before accessing file contents. Desktop supplies paths
// and stat, while the browser already has each File's size.
export async function projectInputFiles(files, record, { describe, size }) {
  if (record === 'count') {
    let bytes = 0;
    for (const file of files) bytes += await size(file);
    return { count: files.length, bytes };
  }
  const records = [];
  for (const file of files) records.push(await describe(file));
  return records;
}

const imageTypes = new Set(['neuro:volume', 'neuro:mask', 'neuro:label-map']);
export const convertsDicom = input => imageTypes.has(input.type) && input.formats.includes('dicom');
const isNifti = file => /\.nii(?:\.gz)?$/i.test(file.name);
const stem = name => name.replace(/\.nii(?:\.gz)?$|\.(?:json|bval|bvec)$/i, '');

function parseNifti2Dims(bytes) {
  if (bytes.byteLength < 540) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian;
  if (view.getInt32(0, true) === 540) littleEndian = true;
  else if (view.getInt32(0, false) === 540) littleEndian = false;
  else return null;
  const magic = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (magic !== 'n+2\0' && magic !== 'ni2\0') return null;
  const ndim = Number(view.getBigInt64(16, littleEndian));
  if (!Number.isInteger(ndim) || ndim < 1 || ndim > 7) return null;
  const dims = [];
  for (let i = 1; i <= ndim; i++) dims.push(Number(view.getBigInt64(16 + i * 8, littleEndian)));
  return dims;
}

async function candidate(file, sidecars, signal) {
  const { decodeNiftiBuffer, parseNiftiHeader, isValidNifti1 } = await import('../file-io/NiftiUtils.js');
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer());
  signal?.throwIfAborted();
  let dimensions;
  if (isValidNifti1(bytes)) {
    const header = parseNiftiHeader(bytes);
    dimensions = header.dims.slice(1, header.dims[0] + 1);
  } else {
    dimensions = parseNifti2Dims(bytes);
    if (!dimensions) throw new Error(`Invalid NIfTI-1/2 image: ${file.name}`);
  }
  const metadata = {};
  for (const sidecar of sidecars.filter(file => /\.json$/i.test(file.name))) {
    const value = JSON.parse(await sidecar.text());
    for (const key of ['Modality', 'SeriesNumber', 'ImageType', 'EchoNumber', 'EchoTime', 'RepetitionTime', 'MagneticFieldStrength']) {
      if (Object.hasOwn(value, key)) metadata[key] = value[key];
    }
  }
  return { filename: file.name, sha256: await sha256(bytes, signal), dimensions, metadata };
}

/**
 * @param {File[]} files
 * @param {any} input
 * @param {{ selection?: any, convertDicom?: any, signal?: AbortSignal }} [options]
 */
export async function prepareImageInput(files, input, { selection, convertDicom, signal } = {}) {
  const direct = files.filter(isNifti);
  const dicom = files.filter(file => !isNifti(file) && !/\.(?:json|bval|bvec)$/i.test(file.name));
  const staged = dicom.map((file, index) => new File([file], `${index + 1}-${file.name}`, { type: file.type, lastModified: file.lastModified }));
  const converted = staged.length ? await convertDicom(staged, { signal, niftiOnly: false }) : [];
  signal?.throwIfAborted();
  const images = [...direct, ...converted.filter(isNifti)];
  if (!images.length) throw new Error('No images produced. Choose NIfTI files or a complete DICOM series.');
  const auxiliary = [...files, ...converted].filter(file => /\.(?:json|bval|bvec)$/i.test(file.name));
  // Candidate descriptors also contain filenames and hashes. Count-only roles
  // must skip them even for direct NIfTIs on a DICOM-capable input.
  if (input.record === 'count') {
    if (selection !== undefined) throw new Error('Count-only inputs do not support checksum selection.');
    if (images.length < (input.minimum ?? 1) || images.length > (input.maximum ?? Infinity)) {
      throw new Error(`Input image cardinality mismatch: received ${images.length}`);
    }
    const sidecars = images.flatMap(image => auxiliary.filter(file => stem(file.name) === stem(image.name)));
    return { files: images, details: { sidecars, conversion: { converter: dicom.length ? 'dcm2niix' : null } } };
  }
  const details = [];
  for (const file of images) {
    const sidecars = auxiliary.filter(sidecar => stem(sidecar.name) === stem(file.name));
    details.push({ file, sidecars, descriptor: await candidate(file, sidecars, signal) });
  }
  let selected = details;
  if (selection !== undefined) {
    selected = details.filter(entry => entry.descriptor.sha256 === selection);
    if (selected.length !== 1) throw Object.assign(new Error('The selected series is absent or ambiguous; inspect the current input again.'), {
      code: 'INVALID_SERIES_SELECTION', candidates: details.map(entry => entry.descriptor),
    });
  } else if (input.maximum === 1 && details.length !== 1) {
    throw Object.assign(new Error('Select one converted image by its content checksum.'), {
      code: 'SERIES_SELECTION_REQUIRED', candidates: details.map(entry => entry.descriptor),
    });
  }
  if (selected.length < (input.minimum ?? 1) || selected.length > (input.maximum ?? Infinity)) {
    throw new Error(`Input image cardinality mismatch: received ${selected.length}`);
  }
  return {
    files: selected.map(entry => entry.file),
    details: {
      sidecars: selected.flatMap(entry => entry.sidecars),
      conversion: { converter: dicom.length ? 'dcm2niix' : null, candidates: details.map(entry => entry.descriptor), selected: selected.map(entry => entry.descriptor.sha256) },
    },
  };
}
