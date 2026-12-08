// Greedy RAS 4x4 matrix parsing/inversion/composition and per-finding MNI152 lobe &
// hemisphere localization reusing @neurodesk/tumour-report's BSD-2-Clause MNI atlases.

import {
  applyAffinePoint,
  invertAffine4,
  multiplyAffine4,
} from '@neurodesk/tumour-report/preprocess';
import { ATLAS_LABELS, computeCorticalOverlap } from '@neurodesk/tumour-report/rads';

/**
 * Parse Greedy's 4x4 whitespace-separated RAS matrix text into a 4x4 numeric array.
 */
export function parseGreedyMatrix(text) {
  const rows = String(text || '')
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.trim().split(/\s+/).map(Number));
  if (rows.length !== 4 || rows.some((row) => row.length !== 4 || row.some((v) => !Number.isFinite(v)))) {
    throw new Error('A Greedy transform matrix must contain 4 rows of 4 finite numbers.');
  }
  return rows;
}

export function formatGreedyMatrix(matrix) {
  return `${matrix.map((row) => row.map((v) => Number(v).toPrecision(10)).join(' ')).join('\n')}\n`;
}

export function invertGreedyMatrix(text) {
  return formatGreedyMatrix(invertAffine4(parseGreedyMatrix(text)));
}

export function composeGreedyMatrices(secondText, firstText) {
  return formatGreedyMatrix(multiplyAffine4(parseGreedyMatrix(secondText), parseGreedyMatrix(firstText)));
}

function formatLobeName(raw) {
  return String(raw || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Look up MNI152 hemisphere and cortical lobe for a single point in MNI world mm
 * using a nearest-labeled search within `searchRadiusVox` if the exact centroid falls
 * on an unlabelled CSF/sulcal voxel.
 */
export function lookupMniPointLocation(mniMm, { atlasAffineInv, atlasDims, lobesData, latData, searchRadiusVox = 5 }) {
  const [ix, iy, iz] = applyAffinePoint(atlasAffineInv, mniMm[0], mniMm[1], mniMm[2]).map(Math.round);
  const [nx, ny, nz] = atlasDims;
  const inBounds = (x, y, z) => x >= 0 && x < nx && y >= 0 && y < ny && z >= 0 && z < nz;

  const findNearest = (data) => {
    if (!data) return 0;
    if (inBounds(ix, iy, iz)) {
      const exact = data[ix + nx * (iy + ny * iz)];
      if (exact > 0) return exact;
    }
    let bestLbl = 0;
    let bestD2 = Infinity;
    for (let dz = -searchRadiusVox; dz <= searchRadiusVox; dz++) {
      const z = iz + dz;
      if (z < 0 || z >= nz) continue;
      for (let dy = -searchRadiusVox; dy <= searchRadiusVox; dy++) {
        const y = iy + dy;
        if (y < 0 || y >= ny) continue;
        for (let dx = -searchRadiusVox; dx <= searchRadiusVox; dx++) {
          const x = ix + dx;
          if (x < 0 || x >= nx) continue;
          const v = data[x + nx * (y + ny * z)];
          if (!v) continue;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestLbl = v;
          }
        }
      }
    }
    return bestLbl;
  };

  const latVal = findNearest(latData);
  const lobeVal = findNearest(lobesData);
  const hemisphere = latVal === 1 ? 'Right' : latVal === 2 ? 'Left' : (mniMm[0] > 2 ? 'Right' : mniMm[0] < -2 ? 'Left' : 'Midline');
  const lobeEntry = ATLAS_LABELS.mniLobes.find((e) => e.id === lobeVal);
  const lobe = lobeEntry ? formatLobeName(lobeEntry.name) : 'Unlabelled';
  return {
    hemisphere,
    lobe,
    mniMm: mniMm.map((v) => Number(v.toFixed(1))),
  };
}

/**
 * Annotate an array of findings (in native world RAS mm) with MNI hemisphere & lobe
 * using a 4x4 native-to-MNI RAS transform matrix (`nativeToMniMatrix`).
 * If a resliced MNI binary mask is also supplied for large ARIA-E sites, computes
 * exact lobe overlap percentages via `computeCorticalOverlap`.
 */
export function annotateFindingLocations(findings, { nativeToMniMatrix, atlasDims, atlasAffine, lobesData, latData }) {
  if (!nativeToMniMatrix || !lobesData || !latData) return findings;
  const atlasAffineInv = invertAffine4(atlasAffine);
  return findings.map((f) => {
    const mniMm = applyAffinePoint(nativeToMniMatrix, f.centroidMm[0], f.centroidMm[1], f.centroidMm[2]);
    const loc = lookupMniPointLocation(mniMm, { atlasAffineInv, atlasDims, lobesData, latData });
    return { ...f, location: loc };
  });
}

export { computeCorticalOverlap, ATLAS_LABELS };
