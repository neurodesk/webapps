import type { NVImage } from "@niivue/niivue";

/** NiiVue mm2vox rounds to the nearest centre in its oriented RAS grid. */
export function rasVoxelAt(img: NVImage, mm: ArrayLike<number>): [number, number, number] | null {
  if (!img.dimsRAS || mm.length !== 3 || !Array.from(mm).every(Number.isFinite)) return null;
  const vox = img.mm2vox(Array.from(mm));
  const [x, y, z] = [vox[0]!, vox[1]!, vox[2]!];
  const [, nx, ny, nz] = img.dimsRAS;
  if (!(x >= 0 && x < nx! && y >= 0 && y < ny! && z >= 0 && z < nz!)) return null;
  return [x, y, z];
}

/** Use the same RAS-to-storage matrix as NVImage.getValue, with the immutable label array. */
export function storageLabelAt(img: NVImage, labels: ArrayLike<number>, mm: ArrayLike<number>): number | null {
  const vox = rasVoxelAt(img, mm);
  const dims = img.hdr?.dims;
  const m = img.toRASvox;
  if (!vox || !dims || !m) return null;
  const [x, y, z] = vox;
  const i = Math.round(m[0] * x + m[4] * y + m[8] * z + m[12]);
  const j = Math.round(m[1] * x + m[5] * y + m[9] * z + m[13]);
  const k = Math.round(m[2] * x + m[6] * y + m[10] * z + m[14]);
  const [, ni, nj, nk] = dims;
  if (!(i >= 0 && i < ni && j >= 0 && j < nj && k >= 0 && k < nk)) return null;
  return labels[i + ni * (j + nj * k)] ?? null;
}
