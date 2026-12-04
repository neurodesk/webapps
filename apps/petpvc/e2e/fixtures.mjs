import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

export const primaryExample = examples[0];
export const primaryPetFile = primaryExample.files.find((f) => f.role === "image");
export const primaryMaskFile = primaryExample.files.find((f) => f.role === "mask");

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const inflate = (bytes) => (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes);

export function niftiFile(name, bytes) {
  return {
    name,
    mimeType: name.endsWith(".gz") ? "application/gzip" : "application/octet-stream",
    buffer: Buffer.from(bytes),
  };
}

function encodeNifti1({ dims, pixdim = [1, 2, 2, 2, 1], datatype = 16, data, srow = null }) {
  const bytesPerVoxel = datatype === 4 ? 2 : 4;
  const totalVoxels = dims.slice(1, dims[0] + 1).reduce((a, b) => a * b, 1);
  const voxOffset = 352;
  const buf = new ArrayBuffer(voxOffset + totalVoxels * bytesPerVoxel);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  for (let i = 0; i < dims.length; i++) view.setInt16(40 + i * 2, dims[i], true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
  for (let i = 0; i < pixdim.length; i++) view.setFloat32(76 + i * 4, pixdim[i], true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, 2); // mm
  view.setInt16(254, 1, true); // sform_code = 1
  const mat = srow ?? [
    [pixdim[1], 0, 0, 0],
    [0, pixdim[2], 0, 0],
    [0, 0, pixdim[3], 0],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      view.setFloat32(280 + (r * 4 + c) * 4, mat[r][c], true);
    }
  }
  const magic = [0x6e, 0x2b, 0x31, 0x00];
  for (let i = 0; i < 4; i++) view.setUint8(344 + i, magic[i]);

  for (let i = 0; i < totalVoxels; i++) {
    const off = voxOffset + i * bytesPerVoxel;
    if (datatype === 4) view.setInt16(off, data[i], true);
    else view.setFloat32(off, data[i], true);
  }
  return new Uint8Array(buf);
}

/** Deterministic 12x12x12 synthetic PET phantom (hot inner core + warm shell + background). */
export function makeSyntheticPetPhantom() {
  const n = 12 * 12 * 12;
  const data = new Float32Array(n).fill(2.0);
  for (let z = 3; z < 9; z++) {
    for (let y = 3; y < 9; y++) {
      for (let x = 3; x < 9; x++) {
        const i = x + 12 * (y + 12 * z);
        const core = x >= 5 && x < 7 && y >= 5 && y < 7 && z >= 5 && z < 7;
        data[i] = core ? 24.0 : 8.0;
      }
    }
  }
  return encodeNifti1({ dims: [3, 12, 12, 12], data });
}

/** Matching 12x12x12 3D signed-int16 parcellation (labels 0, 1, 2). */
export function makeSyntheticDiscreteMask() {
  const n = 12 * 12 * 12;
  const labels = new Int16Array(n);
  for (let z = 3; z < 9; z++) {
    for (let y = 3; y < 9; y++) {
      for (let x = 3; x < 9; x++) {
        const i = x + 12 * (y + 12 * z);
        const core = x >= 5 && x < 7 && y >= 5 && y < 7 && z >= 5 && z < 7;
        labels[i] = core ? 2 : 1;
      }
    }
  }
  return encodeNifti1({ dims: [3, 12, 12, 12], datatype: 4, data: labels });
}

/** Invalid 4D dynamic PET (3 frames) for refusal tests. */
export function makeDynamic4dPet() {
  const data = new Float32Array(8 * 8 * 8 * 3).fill(5.0);
  return encodeNifti1({ dims: [4, 8, 8, 8, 3], data });
}

/** Grid-mismatched 10x10x10 3D label map for refusal tests. */
export function makeMismatchedMask() {
  const data = new Int16Array(10 * 10 * 10);
  data.fill(1, 0, 200);
  return encodeNifti1({ dims: [3, 10, 10, 10], datatype: 4, data });
}
