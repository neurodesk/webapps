import { writeNiftiVolume } from "../packages/components/src/file-io/nifti-volume.js";

// A known foreground line in a 3D grid. The other three lines are background.
export function nii(values) {
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const data = new Float32Array(values.length * 4);
  data.set(values);
  return [new File([writeNiftiVolume({ data, dims: [values.length, 2, 2], affine })], "input.nii")];
}
