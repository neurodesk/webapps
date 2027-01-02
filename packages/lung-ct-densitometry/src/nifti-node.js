// Thin package-configured wrapper around @neurodesk/nifti-io/node.
import {
  assertAlignedCompanion as assertAlignedCompanionBase,
  readNifti4d as readNifti4dBase,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
  writeNifti3dUint8Gz,
} from '@neurodesk/nifti-io/node';

export { writeNifti3dFloat32Gz, writeNifti3dLabelGz, writeNifti3dUint8Gz };

export function readNifti4d(rawBytes, options = {}) {
  return readNifti4dBase(rawBytes, {
    requireCodedTransform: false,
    allowUncodedTr: true,
    allowUnitless: true,
    warnUnitless: false,
    ...options,
  });
}

export function assertAlignedCompanion(primary, companion, label = 'Companion volume', opts = {}) {
  const resolved = typeof opts === 'number' ? opts : { maxCornerErrorMm: 0.5, ...opts };
  return assertAlignedCompanionBase(primary, companion, label, resolved);
}
