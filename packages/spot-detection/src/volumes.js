// The NIfTI files the page shows and downloads, built from (z, y, x) or (y, x) arrays.
export {
  niftiBufferNm as niftiBuffer,
  niftiFileNm as niftiFile,
} from "@neurodesk/microscopy-core/niivue";

// Rings of radius 3 voxels around each spot, in its xy plane: the spot itself stays visible.
export function overlayVolume(shape, spots) {
  const [nz, ny, nx] = shape.length === 3 ? shape : [1, ...shape];
  const data = new Uint8Array(nz * ny * nx);
  for (const spot of spots) {
    const [z, y, x] = spot.length === 3 ? spot : [0, ...spot];
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const r2 = dx * dx + dy * dy;
        if (r2 < 5 || r2 > 10) continue;
        const yy = y + dy;
        const xx = x + dx;
        if (yy >= 0 && yy < ny && xx >= 0 && xx < nx) data[(z * ny + yy) * nx + xx] = 1;
      }
    }
  }
  return { data, shape };
}
