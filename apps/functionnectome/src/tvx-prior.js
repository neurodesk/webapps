// Build a 100-parcel lateralized cortical-to-white-matter regionwise structural prior
// on the MNI152 2mm LAS grid (91 x 109 x 91) directly from:
//   1. ENIGMA Symmetric 65-bundle White Matter Tractography Atlas (.tvx, 1mm MNI152 LAS, CC-BY-4.0)
//   2. Schaefer 2018 100-Parcel 7-Network Cortical Parcellation (2mm MNI152 LAS, MIT)
//
// For each streamline s across all 65 white-matter bundles, we map its 1mm MNI voxels to the
// exact 2mm grid (x>>1, y>>1, z>>1), identify all Schaefer-100 cortical parcels touched along
// the GM/WM interface (1-voxel 6-connected interface dilation), and accumulate streamline
// visitation counts per parcel. Each parcel's structural prior is P_r(v) = count_r(v) / N_r
// in float32, stored in compact sparse CSR typed arrays (~10.6 MB total).

import { decodeNiftiBuffer, readNiftiImageData } from "@neurodesk/webapp-components/file-io";
import { MNI2MM_AFFINE, MNI2MM_DIMS } from "./config.js";

const TVX_SIGNATURE = 0x0a585654; // "TVX\n"

/**
 * Parse Schaefer2018_100Parcels_7Networks_order_FSLMNI152_2mm.Centroid_RAS.csv
 * into a Map<number, string> mapping parcel integer ID (1..100) to official ROI Name.
 */
export function parseSchaeferLabelsCsv(csvText) {
  const labels = new Map();
  const lines = String(csvText || "").trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(",");
    if (parts.length < 2) continue;
    const id = Number.parseInt(parts[0].trim(), 10);
    const name = parts[1].trim();
    if (Number.isInteger(id) && id > 0 && name) {
      labels.set(id, name);
    }
  }
  return labels;
}

/**
 * Build sparse regionwise structural prior from uncompressed TVX bytes + Schaefer-100 2mm NIfTI bytes.
 */
export async function buildSchaeferEnigmaPrior({ tvxBytes, schaeferNiiBytes, labelMap = null }) {
  const [nx, ny, nz] = MNI2MM_DIMS;
  const nvox = nx * ny * nz;
  const slice2 = nx * ny;

  // 1. Decode Schaefer-100 2mm NIfTI
  const rawAtlasBuf = await decodeNiftiBuffer(schaeferNiiBytes);
  const { data: rawAtlas, dims } = readNiftiImageData(rawAtlasBuf, Float32Array);
  if (dims[0] !== nx || dims[1] !== ny || dims[2] !== nz) {
    throw new Error(`Unexpected Schaefer atlas dimensions: ${dims.join("x")} (expected ${nx}x${ny}x${nz}).`);
  }
  const labels = new Uint16Array(nvox);
  let maxLabel = 0;
  for (let v = 0; v < nvox; v++) {
    const lbl = Math.round(rawAtlas[v]);
    if (lbl > 0) {
      labels[v] = lbl;
      if (lbl > maxLabel) maxLabel = lbl;
    }
  }
  if (maxLabel <= 0) throw new Error("Schaefer parcellation contains no non-zero parcels.");

  // Collect exact GM mask voxels per parcel (un-dilated cortical parcel voxels for BOLD median extraction).
  const parcelMaskCounts = new Uint32Array(maxLabel + 1);
  for (let v = 0; v < nvox; v++) {
    const lbl = labels[v];
    if (lbl > 0) parcelMaskCounts[lbl]++;
  }
  const parcelMasks = Array.from({ length: maxLabel + 1 }, (_, r) =>
    r > 0 ? new Uint32Array(parcelMaskCounts[r]) : null,
  );
  const maskWritePos = new Uint32Array(maxLabel + 1);
  for (let v = 0; v < nvox; v++) {
    const lbl = labels[v];
    if (lbl > 0) {
      parcelMasks[lbl][maskWritePos[lbl]++] = v;
    }
  }

  // 1-voxel 6-connected GM/WM interface dilation for streamline-to-parcel contact lookup along streamlines.
  // Note: 1 mm -> 2 mm mapping uses floor binning (x >> 1), matching the 2:1 MNI152 grid origin (up to 1 mm rounding).
  const interfaceLookup = new Uint16Array(labels);
  for (let z = 0; z < nz; z++) {
    const zOff = z * slice2;
    for (let y = 0; y < ny; y++) {
      const rowOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const idx = rowOff + x;
        if (labels[idx] !== 0) continue;
        if (x > 0 && labels[idx - 1]) interfaceLookup[idx] = labels[idx - 1];
        else if (x + 1 < nx && labels[idx + 1]) interfaceLookup[idx] = labels[idx + 1];
        else if (y > 0 && labels[idx - nx]) interfaceLookup[idx] = labels[idx - nx];
        else if (y + 1 < ny && labels[idx + nx]) interfaceLookup[idx] = labels[idx + nx];
        else if (z > 0 && labels[idx - slice2]) interfaceLookup[idx] = labels[idx - slice2];
        else if (z + 1 < nz && labels[idx + slice2]) interfaceLookup[idx] = labels[idx + slice2];
      }
    }
  }

  // 2. Validate and walk TVX streamlines
  const tvx = tvxBytes instanceof Uint8Array ? tvxBytes : new Uint8Array(tvxBytes);
  const dv = new DataView(tvx.buffer, tvx.byteOffset, tvx.byteLength);
  if (tvx.byteLength < 68 || dv.getUint32(0, true) !== TVX_SIGNATURE) {
    throw new Error("Invalid TVX tractography atlas header.");
  }
  const dx1 = dv.getUint32(4, true);
  const dy1 = dv.getUint32(8, true);
  const dz1 = dv.getUint32(12, true);
  const ntract = dv.getUint32(64, true);
  if (dx1 !== nx * 2 || dy1 !== ny * 2 || dz1 !== nz * 2) {
    throw new Error(`TVX grid ${dx1}x${dy1}x${dz1} does not match 2x MNI152 2mm (${nx * 2}x${ny * 2}x${nz * 2}).`);
  }

  const strideY1 = dx1;
  const strideZ1 = dx1 * dy1;
  const maxV1 = dx1 * dy1 * dz1;
  const dOffsets = new Int32Array(27);
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        dOffsets[dx + 1 + 3 * (dy + 1) + 9 * (dz + 1)] = dx + dy * strideY1 + dz * strideZ1;
      }
    }
  }

  // Process parcels in batches of 25 using reusable Uint32Array buffers (~90 MB peak, zero Map/GC overhead).
  const BATCH_SIZE = 25;
  const parcelStreamlines = new Uint32Array(maxLabel + 1);
  const regions = [];
  const templateMask = new Uint8Array(nvox);
  for (let v = 0; v < nvox; v++) {
    if (labels[v] > 0) templateMask[v] = 1;
  }

  const visited2mm = new Int32Array(nvox);
  const slVoxels = new Uint32Array(4096);
  const touchedFlags = new Uint8Array(BATCH_SIZE);
  const touchedLocal = new Uint8Array(BATCH_SIZE);
  const batchCounts = Array.from({ length: BATCH_SIZE }, () => new Uint32Array(nvox));

  let totalStreamlines = 0;

  for (let batchStart = 1; batchStart <= maxLabel; batchStart += BATCH_SIZE) {
    const batchEnd = Math.min(maxLabel, batchStart + BATCH_SIZE - 1);
    const batchLen = batchEnd - batchStart + 1;
    for (let b = 0; b < batchLen; b++) batchCounts[b].fill(0);

    let slId = 0;
    let pos = 68;
    visited2mm.fill(0);

    for (let t = 0; t < ntract; t++) {
      const noffset = dv.getUint32(pos + 64, true);
      const nbytes = dv.getUint32(pos + 68, true);
      const offStart = pos + 72;
      const streamStart = offStart + noffset * 4;
      const nsl = noffset - 1;

      for (let s = 0; s < nsl; s++) {
        slId++;
        const sStart = streamStart + dv.getUint32(offStart + s * 4, true);
        const sEnd = streamStart + dv.getUint32(offStart + (s + 1) * 4, true);
        if (sEnd - sStart < 4) continue;

        let v1 = dv.getUint32(sStart, true);
        let p = sStart + 4;
        let nVox = 0;
        let nTouched = 0;

        while (true) {
          if (v1 >= 0 && v1 < maxV1) {
            const z1 = (v1 / strideZ1) | 0;
            const rem = v1 - z1 * strideZ1;
            const y1 = (rem / strideY1) | 0;
            const x1 = rem - y1 * strideY1;
            const v2 = (x1 >> 1) + (y1 >> 1) * nx + (z1 >> 1) * slice2;
            if (visited2mm[v2] !== slId) {
              visited2mm[v2] = slId;
              if (nVox < slVoxels.length) slVoxels[nVox++] = v2;
              const lbl = interfaceLookup[v2];
              if (lbl >= batchStart && lbl <= batchEnd) {
                const local = lbl - batchStart;
                if (!touchedFlags[local]) {
                  touchedFlags[local] = 1;
                  touchedLocal[nTouched++] = local;
                }
              }
            }
          }
          if (p >= sEnd) break;
          const code = tvx[p++];
          if (code < 27) {
            v1 += dOffsets[code];
          } else if (code === 27) {
            let u = 0;
            let shift = 0;
            while (p < sEnd) {
              const b = tvx[p++];
              u |= (b & 0x7f) << shift;
              if ((b & 0x80) === 0) break;
              shift += 7;
            }
            const delta = (u >>> 1) ^ -(u & 1);
            v1 += delta;
          } else {
            throw new Error(`Corrupt TVX stream code ${code} in tract ${t}.`);
          }
        }

        for (let i = 0; i < nTouched; i++) {
          const local = touchedLocal[i];
          touchedFlags[local] = 0;
          const lbl = batchStart + local;
          parcelStreamlines[lbl]++;
          const counts = batchCounts[local];
          for (let j = 0; j < nVox; j++) {
            counts[slVoxels[j]]++;
          }
        }
      }

      pos = streamStart + ((nbytes + 3) & ~3);
    }

    if (batchStart === 1) totalStreamlines = slId;

    // Compact batch into sparse float32 arrays P_r(v) = count_r(v) / N_r
    for (let local = 0; local < batchLen; local++) {
      const lbl = batchStart + local;
      const nSl = parcelStreamlines[lbl];
      const counts = batchCounts[local];
      let nnz = 0;
      if (nSl > 0) {
        for (let v = 0; v < nvox; v++) {
          if (counts[v] > 0) nnz++;
        }
      }
      const pmapIndices = new Uint32Array(nnz);
      const pmapWeights = new Float32Array(nnz);
      if (nnz > 0) {
        const invN = 1 / nSl;
        let k = 0;
        for (let v = 0; v < nvox; v++) {
          const c = counts[v];
          if (c > 0) {
            pmapIndices[k] = v;
            pmapWeights[k] = Math.fround(c * invN);
            templateMask[v] = 1;
            k++;
          }
        }
      }
      const id = `Schaefer100_${String(lbl).padStart(3, "0")}`;
      const label = labelMap?.get(lbl) || id;
      regions.push({
        id,
        label,
        maskIndices: parcelMasks[lbl],
        pmapIndices,
        pmapWeights,
      });
    }
  }

  return {
    name: "Schaefer-100 × ENIGMA Symmetric (65 bundles, MNI152 2 mm)",
    shortName: "Schaefer-100 × ENIGMA Symmetric",
    dims: [...MNI2MM_DIMS],
    affine: MNI2MM_AFFINE.map((row) => [...row]),
    templateMask,
    regions,
    streamlines: totalStreamlines,
    tracts: ntract,
  };
}
