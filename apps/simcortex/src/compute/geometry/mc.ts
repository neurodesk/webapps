/**
 * Classic (Lorensen) marching cubes, a port of scikit-image's
 * `marching_cubes(volume, level, method="lorensen")` (the Lewiner-framework
 * implementation with CASESCLASSIC; scikit-image, BSD-3-Clause). Vertex
 * order, vertex sharing through face layers, the inverse-|v| interpolation,
 * float32 vertices, the z-y-x output order and the "descent" face flip are
 * all reproduced.
 */
import { CASES_CLASSIC, EDGE_REL_X, EDGE_REL_Y, EDGE_REL_Z } from "./mcTables";
import type { Dims3 } from "./volume";

const FLT_EPSILON = 2.220446049250313e-16; // np.spacing(1.0)

export interface Mesh {
  /** N×3 vertices (float64 storage, values as produced). */
  verts: Float64Array;
  /** F×3 vertex indices. */
  faces: Int32Array;
}

export function marchingCubesClassic(vol: Float32Array, dims: Dims3, level: number): Mesh {
  const [Nz, Ny, Nx] = dims;
  if (Nz < 2 || Ny < 2 || Nx < 2) throw new Error("Input array must be at least 2x2x2.");
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < vol.length; i++) {
    const v = vol[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  if (level < mn || level > mx) throw new Error("Surface level must be within volume data range.");

  const layerSize = Nx * Ny * 4;
  let layer1 = new Int32Array(layerSize).fill(-1);
  let layer2 = new Int32Array(layerSize).fill(-1);
  let vx = new Float32Array(3 * 1024);
  let nv = 0;
  let fc = new Int32Array(3 * 1024);
  let nf = 0;
  const vv = new Float64Array(8);

  const addVertex = (x: number, y: number, z: number): number => {
    if (nv * 3 + 3 > vx.length) {
      const n = new Float32Array(vx.length * 2);
      n.set(vx);
      vx = n;
    }
    vx[nv * 3] = x;
    vx[nv * 3 + 1] = y;
    vx[nv * 3 + 2] = z;
    return nv++;
  };
  const addFace = (i: number): void => {
    if (nf >= fc.length) {
      const n = new Int32Array(fc.length * 2);
      n.set(fc);
      fc = n;
    }
    fc[nf++] = i;
  };

  for (let z = 0; z <= Nz - 2; z++) {
    // new_z_value: swap the face layers and clear the second
    [layer1, layer2] = [layer2, layer1];
    layer2.fill(-1);
    const zo = z * Ny * Nx;
    const z1 = (z + 1) * Ny * Nx;
    for (let y = 0; y <= Ny - 2; y++) {
      const yo = y * Nx;
      const y1 = (y + 1) * Nx;
      for (let x = 0; x <= Nx - 2; x++) {
        const v0 = vol[zo + yo + x] - level;
        const v1 = vol[zo + yo + x + 1] - level;
        const v2 = vol[zo + y1 + x + 1] - level;
        const v3 = vol[zo + y1 + x] - level;
        const v4 = vol[z1 + yo + x] - level;
        const v5 = vol[z1 + yo + x + 1] - level;
        const v6 = vol[z1 + y1 + x + 1] - level;
        const v7 = vol[z1 + y1 + x] - level;
        const index =
          (v0 > 0 ? 1 : 0) | (v1 > 0 ? 2 : 0) | (v2 > 0 ? 4 : 0) | (v3 > 0 ? 8 : 0) | (v4 > 0 ? 16 : 0) | (v5 > 0 ? 32 : 0) | (v6 > 0 ? 64 : 0) | (v7 > 0 ? 128 : 0);
        const row = index * 16;
        if (CASES_CLASSIC[row] === -1) continue;
        // prepare_for_adding_triangles (note the 2/3 and 6/7 swaps)
        vv[0] = v0;
        vv[1] = v1;
        vv[2] = v3;
        vv[3] = v2;
        vv[4] = v4;
        vv[5] = v5;
        vv[6] = v7;
        vv[7] = v6;
        for (let t = 0; t < 16 && CASES_CLASSIC[row + t] !== -1; t++) {
          let vi = CASES_CLASSIC[row + t];
          // get_index_in_facelayer
          let i = Nx * y + x;
          let j = 0;
          let layer: Int32Array;
          const e = vi;
          if (vi < 8) {
            if (vi < 4) layer = layer1;
            else {
              vi -= 4;
              layer = layer2;
            }
            if (vi === 1) {
              i += 1;
              j = 1;
            } else if (vi === 2) i += Nx;
            else if (vi === 3) j = 1;
          } else {
            layer = layer1;
            j = 2;
            if (vi === 9) i += 1;
            else if (vi === 10) i += Nx + 1;
            else if (vi === 11) i += Nx;
          }
          const li = 4 * i + j;
          let vidx = layer[li];
          if (vidx < 0) {
            const dx1 = EDGE_REL_X[2 * e], dx2 = EDGE_REL_X[2 * e + 1];
            const dy1 = EDGE_REL_Y[2 * e], dy2 = EDGE_REL_Y[2 * e + 1];
            const dz1 = EDGE_REL_Z[2 * e], dz2 = EDGE_REL_Z[2 * e + 1];
            const t1 = 1.0 / (FLT_EPSILON + Math.abs(vv[dz1 * 4 + dy1 * 2 + dx1]));
            const t2 = 1.0 / (FLT_EPSILON + Math.abs(vv[dz2 * 4 + dy2 * 2 + dx2]));
            let fx = 0.0, fy = 0.0, fz = 0.0, ff = 0.0;
            fx += dx1 * t1;
            fy += dy1 * t1;
            fz += dz1 * t1;
            ff += t1;
            fx += dx2 * t2;
            fy += dy2 * t2;
            fz += dz2 * t2;
            ff += t2;
            vidx = addVertex(x + (1 * fx) / ff, y + (1 * fy) / ff, z + (1 * fz) / ff);
            layer[li] = vidx;
          }
          addFace(vidx);
        }
      }
    }
  }
  if (nv === 0) throw new Error("No surface found at the given iso value.");
  // z-y-x vertex order; "descent" gradient direction reverses each triangle.
  const verts = new Float64Array(nv * 3);
  for (let k = 0; k < nv; k++) {
    verts[3 * k] = vx[3 * k + 2];
    verts[3 * k + 1] = vx[3 * k + 1];
    verts[3 * k + 2] = vx[3 * k];
  }
  const faces = new Int32Array(nf);
  for (let k = 0; k < nf; k += 3) {
    faces[k] = fc[k + 2];
    faces[k + 1] = fc[k + 1];
    faces[k + 2] = fc[k];
  }
  return { verts, faces };
}
