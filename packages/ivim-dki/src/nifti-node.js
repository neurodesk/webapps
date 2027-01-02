// Thin package-configured wrapper around @neurodesk/nifti-io/node.
import {
  readNifti4d as readNifti4dBase,
  writeNifti3dFloat32Gz,
} from '@neurodesk/nifti-io/node';

export { writeNifti3dFloat32Gz };

export function readNifti4d(rawBytes, options = {}) {
  return readNifti4dBase(rawBytes, {
    requireCodedTransform: false,
    allowUncodedTr: true,
    allowUnitless: true,
    warnUnitless: true,
    ...options,
  });
}
