import { syntheticNifti } from './nifti-fixture.mjs';

/**
 * An uncompressed NIfTI-1 volume of a head-like phantom: a bright scalp shell, a dark
 * skull, and a brain of grey matter around white matter with dark ventricles. It gives a
 * segmentation model anatomy to label without downloading an example.
 */
export function syntheticHeadNifti({ size = 64, voxelMm = 3 } = {}) {
  const origin = -voxelMm * (size - 1) / 2;
  const centre = (size - 1) / 2;
  return new Uint8Array(syntheticNifti({
    dims: [size, size, size],
    spacing: [voxelMm, voxelMm, voxelMm],
    datatype: 'uint8',
    xyztUnits: 2,
    qformCode: 0,
    sformCode: 1,
    origin: [origin, origin, origin],
    value: (_i, x, y, z) => {
      // Radius in millimetres on a head 150 mm wide, 185 mm long and 165 mm tall.
      const radius = Math.hypot((x - centre) * voxelMm / 75, (y - centre) * voxelMm / 92, (z - centre) * voxelMm / 82);
      const ventricle = Math.hypot((Math.abs(x - centre) * voxelMm - 12) / 9, (y - centre) * voxelMm / 30, (z - centre) * voxelMm / 12) < 1;
      let value = 0;
      if (radius < 1) value = 190;
      if (radius < 0.93) value = 25;
      if (radius < 0.86) value = 40;
      if (radius < 0.83) value = 95;
      if (radius < 0.7) value = 150;
      if (ventricle) value = 35;
      return value;
    },
    gzip: false,
  }));
}
