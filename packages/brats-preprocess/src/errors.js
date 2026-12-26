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

export function classifyErrorReason(error) {
  const raw = String(error instanceof Error ? error.message : error).toLowerCase();
  if (/out of memory|oom|allocation failed|memory access out of bounds|rangeerror.*array buffer/.test(raw)) {
    return 'out of memory';
  }
  if (/gzip|gunzip|inflate|zlib|incorrect header|invalid.*block|unexpected end|corrupt|compressed data|decompression|truncated|incomplete/.test(raw)) {
    return 'damaged gzip';
  }
  if (/unsupported.*datatype|data type|datatype/.test(raw)) {
    return 'unsupported data type';
  }
  if (/3d|4d|dimension|shape|grid|voxel|240/.test(raw)) {
    return 'wrong dimensions';
  }
  if (/not.*nifti|invalid.*nifti|magic|sizeof_hdr|header.*too short|invalid image size/.test(raw)) {
    return 'not NIfTI';
  }
  if (/dicom|dcm2niix/.test(raw)) {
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
