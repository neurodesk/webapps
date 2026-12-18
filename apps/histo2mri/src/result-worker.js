// Reads transform grids and rasterises their sheets off the page's thread. Stateless: each
// request carries what it needs. Messages:
//   { id, type: "read", buffer }   → { id, grid }
//   { id, type: "overlay", grid, geometry, dims, affine, sourceHeader, colours, extent, name }
//                                  → { id, nifti, origin, size, voxels, zRange, centreVoxel }
//   any failure                    → { id, error }
import { readNpz } from "./npz.js";
import { rasterizeSheet, readTransformGrid, rgbaNifti } from "./result.js";

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === "read") {
      self.postMessage({ id, grid: readTransformGrid(await readNpz(data.buffer)) });
      return;
    }
    if (type === "overlay") {
      const raster = rasterizeSheet(data.grid, data.geometry, data.dims, data.colours, { extent: data.extent, reserve: 352 });
      const nifti = rgbaNifti(raster.rgba, raster.size, data.affine, raster.origin, { description: data.name, sourceHeader: data.sourceHeader });
      const { origin, size, voxels, zRange, centreVoxel } = raster;
      self.postMessage({ id, nifti, origin, size, voxels, zRange, centreVoxel }, [nifti]);
      return;
    }
    throw new Error(`Unknown request ${type}.`);
  } catch (error) {
    self.postMessage({ id, error: error?.message || String(error) });
  }
};
