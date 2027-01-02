// Thin package-configured wrapper around @neurodesk/nifti-io/node.
import {
  assertAlignedCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  readNifti4d as readNifti4dBase,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
  writeNifti3dUint8Gz,
} from '@neurodesk/nifti-io/node';

export {
  assertAlignedCompanion,
  assertSafeReportPath,
  parseStrictDecimal,
  validateIntegerLabels,
  writeNifti3dFloat32Gz,
  writeNifti3dLabelGz,
  writeNifti3dUint8Gz,
};

export function readNifti4d(rawBytes, options = {}) {
  return readNifti4dBase(rawBytes, {
    strictMagic: true,
    strictBitpix: true,
    warnUnitless: false,
    ...options,
  });
}
