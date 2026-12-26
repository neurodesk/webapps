// Safe border-error classification shared by @neurodesk/brats-preprocess, AURORA, and GlioMODA.
// Our own role-based messages (UserFacingError) pass through verbatim with their numbers intact;
// third-party errors (file readers, gzip, dcm2niix, NiiVue, WebGPU, ONNX Runtime) are mapped to
// a closed set of plain-English reasons so raw filenames or paths can never leak into UI or logs.

export class UserFacingError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'UserFacingError';
    this.userFacing = true;
  }
}

function hasAny(text, terms) {
  return terms.some((term) => text.includes(term));
}

export function classifyErrorReason(error) {
  const raw = String(error instanceof Error ? error.message : error).slice(0, 1024).toLowerCase();
  if (
    hasAny(raw, ['out of memory', 'oom', 'allocation failed', 'memory access out of bounds'])
    || (raw.includes('rangeerror') && raw.includes('array buffer'))
  ) {
    return 'out of memory';
  }
  if (
    hasAny(raw, [
      'gzip',
      'gunzip',
      'inflate',
      'zlib',
      'incorrect header',
      'corrupt',
      'compressed data',
      'decompression',
    ])
    || (raw.includes('invalid') && raw.includes('block'))
    || (raw.includes('unexpected end') && !raw.includes('nifti'))
  ) {
    return 'damaged gzip';
  }
  if (hasAny(raw, ['truncated', 'incomplete', 'unexpected end'])) {
    return 'file is incomplete or damaged';
  }
  if (hasAny(raw, ['data type', 'datatype'])) {
    return 'unsupported data type';
  }
  if (hasAny(raw, ['3d', '4d', 'dimension', 'shape', 'grid', 'voxel', '240'])) {
    return 'wrong dimensions';
  }
  if (
    hasAny(raw, ['magic', 'sizeof_hdr', 'invalid image size', 'choose a valid nifti', 'must be a nifti'])
    || (raw.includes('nifti') && (raw.includes('not') || raw.includes('invalid')))
    || (raw.includes('header') && raw.includes('too short'))
  ) {
    return 'not NIfTI';
  }
  if (hasAny(raw, ['dicom', 'dcm2niix'])) {
    return 'DICOM conversion failed';
  }
  return 'other';
}

export function formatBorderError(roleLabel, action, error) {
  if (error?.userFacing) return error.message;
  const reason = classifyErrorReason(error);
  if (action === 'DICOM conversion failed' && reason === 'DICOM conversion failed') {
    return `${roleLabel}: DICOM conversion failed.`;
  }
  return `${roleLabel}: ${action} (${reason}).`;
}
