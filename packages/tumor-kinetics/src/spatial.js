/**
 * Baseline-vs-final spatial longitudinal change map and overlap metrics.
 *
 * Change-map label encoding (uint8 3D volume):
 *   0 = Background (absent at both baseline and final)
 *   1 = Persistent (present at both baseline and final)
 *   2 = New / Expanded (absent at baseline, present at final)
 *   3 = Regressed / Resolved (present at baseline, absent at final)
 */

import { voxelToWorld } from './geometry.js';

export function computeSpatialChange(baseMask, finalMask, geom) {
  const [nx, ny, nz] = geom.shape;
  const nxy = nx * ny;
  const total = nxy * nz;
  const changeMap = new Uint8Array(total);

  let persistentVoxels = 0;
  let expandedVoxels = 0;
  let regressedVoxels = 0;

  let baseCount = 0;
  let baseSumI = 0;
  let baseSumJ = 0;
  let baseSumK = 0;

  let finalCount = 0;
  let finalSumI = 0;
  let finalSumJ = 0;
  let finalSumK = 0;

  for (let k = 0; k < nz; k += 1) {
    const kOff = k * nxy;
    for (let j = 0; j < ny; j += 1) {
      const jkOff = kOff + j * nx;
      for (let i = 0; i < nx; i += 1) {
        const idx = jkOff + i;
        const b = baseMask[idx] !== 0;
        const f = finalMask[idx] !== 0;
        if (b) {
          baseCount += 1;
          baseSumI += i;
          baseSumJ += j;
          baseSumK += k;
        }
        if (f) {
          finalCount += 1;
          finalSumI += i;
          finalSumJ += j;
          finalSumK += k;
        }
        if (b && f) {
          changeMap[idx] = 1;
          persistentVoxels += 1;
        } else if (!b && f) {
          changeMap[idx] = 2;
          expandedVoxels += 1;
        } else if (b && !f) {
          changeMap[idx] = 3;
          regressedVoxels += 1;
        }
      }
    }
  }

  const vMl = geom.voxelVolumeMl;
  const persistentVolumeMl = persistentVoxels * vMl;
  const expandedVolumeMl = expandedVoxels * vMl;
  const regressedVolumeMl = regressedVoxels * vMl;
  const baselineVolumeMl = baseCount * vMl;
  const finalVolumeMl = finalCount * vMl;
  const netVolumeChangeMl = finalVolumeMl - baselineVolumeMl;
  const netVolumeChangePct =
    baselineVolumeMl > 0 ? (netVolumeChangeMl / baselineVolumeMl) * 100 : null;

  const unionVoxels = persistentVoxels + expandedVoxels + regressedVoxels;
  const sumVoxels = baseCount + finalCount;
  const dice = sumVoxels > 0 ? (2 * persistentVoxels) / sumVoxels : null;
  const jaccard = unionVoxels > 0 ? persistentVoxels / unionVoxels : null;

  const baselineCentroidMm =
    baseCount > 0
      ? voxelToWorld(geom.affine, baseSumI / baseCount, baseSumJ / baseCount, baseSumK / baseCount)
      : null;
  const finalCentroidMm =
    finalCount > 0
      ? voxelToWorld(
          geom.affine,
          finalSumI / finalCount,
          finalSumJ / finalCount,
          finalSumK / finalCount,
        )
      : null;
  const centroidShiftMm =
    baselineCentroidMm && finalCentroidMm
      ? Math.hypot(
          finalCentroidMm[0] - baselineCentroidMm[0],
          finalCentroidMm[1] - baselineCentroidMm[1],
          finalCentroidMm[2] - baselineCentroidMm[2],
        )
      : null;

  return {
    changeMap,
    metrics: {
      baselineVolumeMl,
      finalVolumeMl,
      persistentVolumeMl,
      expandedVolumeMl,
      regressedVolumeMl,
      netVolumeChangeMl,
      netVolumeChangePct,
      persistentVoxels,
      expandedVoxels,
      regressedVoxels,
      dice,
      jaccard,
      baselineCentroidMm,
      finalCentroidMm,
      centroidShiftMm,
    },
  };
}
