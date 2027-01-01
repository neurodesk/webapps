/**
 * Exact preprocessing & inverse spatial transforms matching MIC-DKFZ/TractSeg 2.10.0:
 *   - img_utils.get_flip_axis_to_match_MNI_space / flip_axis
 *   - data_utils.crop_to_nonzero / pad_and_scale_img_to_square_img
 *   - data_utils.cut_and_scale_img_back_to_original_img / add_original_zero_padding_again
 *   - data_utils.sample_slices + DLDABG_standalone.ZeroMeanUnitVarianceTransform
 *
 * All 4D arrays use NIfTI-1 channel-first Fortran spatial order:
 *   index(x, y, z, c) = ((c * nz + z) * ny + y) * nx + x
 */

export function getFlipAxesToMatchMni(affine) {
  const axes = [];
  if (affine[0][0] > 0) axes.push('x');
  if (affine[1][1] < 0) axes.push('y');
  if (affine[2][2] < 0) axes.push('z');
  return axes;
}

export function flipVolume4D(data, dims, axes) {
  if (!axes || axes.length === 0) return data;
  const [nx, ny, nz, nc] = dims;
  const flipX = axes.includes('x');
  const flipY = axes.includes('y');
  const flipZ = axes.includes('z');
  if (!flipX && !flipY && !flipZ) return data;

  const out = new data.constructor(data.length);
  const nxy = nx * ny;
  const nxyz = nxy * nz;
  for (let c = 0; c < nc; c++) {
    const cOff = c * nxyz;
    for (let z = 0; z < nz; z++) {
      const sz = flipZ ? nz - 1 - z : z;
      const dstZ = cOff + z * nxy;
      const srcZ = cOff + sz * nxy;
      for (let y = 0; y < ny; y++) {
        const sy = flipY ? ny - 1 - y : y;
        const dstY = dstZ + y * nx;
        const srcY = srcZ + sy * nx;
        if (flipX) {
          for (let x = 0; x < nx; x++) {
            out[dstY + x] = data[srcY + (nx - 1 - x)];
          }
        } else {
          out.set(data.subarray(srcY, srcY + nx), dstY);
        }
      }
    }
  }
  return out;
}

export function sanitizePeaks(data) {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

export function cropToNonzero(data, dims) {
  const [nx, ny, nz, nc] = dims;
  const nxy = nx * ny;
  const nxyz = nxy * nz;

  let xMin = nx, xMax = -1;
  let yMin = ny, yMax = -1;
  let zMin = nz, zMax = -1;

  for (let c = 0; c < nc; c++) {
    const cOff = c * nxyz;
    for (let z = 0; z < nz; z++) {
      const zOff = cOff + z * nxy;
      for (let y = 0; y < ny; y++) {
        const yOff = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          if (data[yOff + x] !== 0) {
            if (x < xMin) xMin = x;
            if (x > xMax) xMax = x;
            if (y < yMin) yMin = y;
            if (y > yMax) yMax = y;
            if (z < zMin) zMin = z;
            if (z > zMax) zMax = z;
          }
        }
      }
    }
  }

  if (xMax < xMin) {
    throw new Error('Input peaks volume is completely empty (all zeros).');
  }

  const bbox = [
    [xMin, xMax + 1],
    [yMin, yMax + 1],
    [zMin, zMax + 1],
  ];
  const cx = xMax - xMin + 1;
  const cy = yMax - yMin + 1;
  const cz = zMax - zMin + 1;
  const cxy = cx * cy;
  const cxyz = cxy * cz;
  const cropped = new Float32Array(cxyz * nc);

  for (let c = 0; c < nc; c++) {
    const srcC = c * nxyz;
    const dstC = c * cxyz;
    for (let z = 0; z < cz; z++) {
      const srcZ = srcC + (z + zMin) * nxy;
      const dstZ = dstC + z * cxy;
      for (let y = 0; y < cy; y++) {
        const srcY = srcZ + (y + yMin) * nx + xMin;
        const dstY = dstZ + y * cx;
        cropped.set(data.subarray(srcY, srcY + cx), dstY);
      }
    }
  }

  return {
    data: cropped,
    dims: [cx, cy, cz, nc],
    bbox,
    originalShape: [nx, ny, nz, nc],
  };
}

/**
 * Build nearest-neighbor index map matching `scipy.ndimage.zoom(arr, zoom, order=0)`.
 * SciPy's C nearest-neighbor spline (`ni_interpolation.c`) rounds coordinates via `floor(x + 0.5)`.
 */
export function buildNearestZoomMap(inLen, zoom) {
  const outLen = Math.round(inLen * zoom);
  const map = new Int32Array(outLen);
  if (outLen <= 1 || inLen <= 1) {
    return map;
  }
  const scale = (inLen - 1) / (outLen - 1);
  for (let i = 0; i < outLen; i++) {
    let src = Math.floor(i * scale + 0.5);
    if (src < 0) src = 0;
    else if (src >= inLen) src = inLen - 1;
    map[i] = src;
  }
  return map;
}

export function resizeVolume4DNearest(data, dims, zoom) {
  const [nx, ny, nz, nc] = dims;
  const mapX = buildNearestZoomMap(nx, zoom);
  const mapY = buildNearestZoomMap(ny, zoom);
  const mapZ = buildNearestZoomMap(nz, zoom);
  const ox = mapX.length;
  const oy = mapY.length;
  const oz = mapZ.length;
  const nxy = nx * ny;
  const nxyz = nxy * nz;
  const oxy = ox * oy;
  const oxyz = oxy * oz;

  const out = new data.constructor(oxyz * nc);
  for (let c = 0; c < nc; c++) {
    const srcC = c * nxyz;
    const dstC = c * oxyz;
    for (let z = 0; z < oz; z++) {
      const srcZ = srcC + mapZ[z] * nxy;
      const dstZ = dstC + z * oxy;
      for (let y = 0; y < oy; y++) {
        const srcY = srcZ + mapY[y] * nx;
        const dstY = dstZ + y * ox;
        for (let x = 0; x < ox; x++) {
          out[dstY + x] = data[srcY + mapX[x]];
        }
      }
    }
  }
  return { data: out, dims: [ox, oy, oz, nc] };
}

export function padAndScaleToCube(data, dims, targetSize = 144) {
  const [nx, ny, nz, nc] = dims;
  const biggestDim = Math.max(nx, ny, nz, nc);
  const padX = (biggestDim - nx) / 2;
  const padY = (biggestDim - ny) / 2;
  const padZ = (biggestDim - nz) / 2;
  const ox0 = Math.floor(padX);
  const oy0 = Math.floor(padY);
  const oz0 = Math.floor(padZ);

  const zoom = targetSize / biggestDim;
  const mapX = buildNearestZoomMap(biggestDim, zoom);
  const mapY = buildNearestZoomMap(biggestDim, zoom);
  const mapZ = buildNearestZoomMap(biggestDim, zoom);
  const ox = mapX.length;
  const oy = mapY.length;
  const oz = mapZ.length;

  const nxy = nx * ny;
  const nxyz = nxy * nz;
  const oxy = ox * oy;
  const oxyz = oxy * oz;

  // Directly sample from cropped [nx, ny, nz, nc] into [ox, oy, oz, nc] without
  // allocating an intermediate biggestDim^3 padded volume (prevents multi-GiB spikes).
  const out = new Float32Array(oxyz * nc);
  for (let z = 0; z < oz; z++) {
    const pz = mapZ[z] - oz0;
    if (pz < 0 || pz >= nz) continue;
    const srcZBase = pz * nxy;
    const dstZBase = z * oxy;
    for (let y = 0; y < oy; y++) {
      const py = mapY[y] - oy0;
      if (py < 0 || py >= ny) continue;
      const srcYBase = srcZBase + py * nx;
      const dstYBase = dstZBase + y * ox;
      for (let x = 0; x < ox; x++) {
        const px = mapX[x] - ox0;
        if (px < 0 || px >= nx) continue;
        const srcOff = srcYBase + px;
        const dstOff = dstYBase + x;
        for (let c = 0; c < nc; c++) {
          out[c * oxyz + dstOff] = data[c * nxyz + srcOff];
        }
      }
    }
  }

  return {
    data: out,
    dims: [ox, oy, oz, nc],
    transformation: {
      originalShape: [nx, ny, nz, nc],
      biggestDim,
      padX,
      padY,
      padZ,
      zoom,
    },
  };
}

export function cutAndScaleBack(data, dims, transformation) {
  const invZoom = 1 / transformation.zoom;
  const scaled = resizeVolume4DNearest(data, dims, invZoom);
  const [sx, sy, sz, nc] = scaled.dims;

  const padX = Math.floor(transformation.padX);
  const padY = Math.floor(transformation.padY);
  const padZ = Math.floor(transformation.padZ);
  const xRes = transformation.padX - padX === 0.5 ? 1 : 0;
  const yRes = transformation.padY - padY === 0.5 ? 1 : 0;
  const zRes = transformation.padZ - padZ === 0.5 ? 1 : 0;

  const xEnd = sx - padX - xRes;
  const yEnd = sy - padY - yRes;
  const zEnd = sz - padZ - zRes;
  const ox = xEnd - padX;
  const oy = yEnd - padY;
  const oz = zEnd - padZ;

  const sxy = sx * sy;
  const sxyz = sxy * sz;
  const oxy = ox * oy;
  const oxyz = oxy * oz;
  const out = new data.constructor(oxyz * nc);

  for (let c = 0; c < nc; c++) {
    const srcC = c * sxyz;
    const dstC = c * oxyz;
    for (let z = 0; z < oz; z++) {
      const srcZ = srcC + (z + padZ) * sxy;
      const dstZ = dstC + z * oxy;
      for (let y = 0; y < oy; y++) {
        const srcY = srcZ + (y + padY) * sx + padX;
        const dstY = dstZ + y * ox;
        out.set(scaled.data.subarray(srcY, srcY + ox), dstY);
      }
    }
  }
  return { data: out, dims: [ox, oy, oz, nc] };
}

export function addOriginalZeroPadding(data, dims, bbox, originalSpatialDims) {
  const [cx, cy, cz, nc] = dims;
  const [ox, oy, oz] = originalSpatialDims;
  const [[xMin], [yMin], [zMin]] = bbox;

  const cxy = cx * cy;
  const cxyz = cxy * cz;
  const oxy = ox * oy;
  const oxyz = oxy * oz;
  const out = new data.constructor(oxyz * nc);

  for (let c = 0; c < nc; c++) {
    const srcC = c * cxyz;
    const dstC = c * oxyz;
    for (let z = 0; z < cz; z++) {
      const srcZ = srcC + z * cxy;
      const dstZ = dstC + (z + zMin) * oxy;
      for (let y = 0; y < cy; y++) {
        const srcY = srcZ + y * cx;
        const dstY = dstZ + (y + yMin) * ox + xMin;
        out.set(data.subarray(srcY, srcY + cx), dstY);
      }
    }
  }
  return { data: out, dims: [ox, oy, oz, nc] };
}

/**
 * Precompute the 1D inverse coordinate maps that compose:
 *   1. `cutAndScaleBack` (144^3 -> cropped [cx, cy, cz])
 *   2. `addOriginalZeroPadding` (cropped -> original [ox, oy, oz] at bbox offset)
 *   3. Optional MNI `flipVolume4D` (applied directly on output coordinates)
 *
 * Maps a single 3D channel directly into the target grid with zero intermediate 4D allocations.
 */
export function createInverseCubeMapper(cubeDims, transformation, bbox, originalSpatialDims, flipAxes = []) {
  const [cubeX, cubeY, cubeZ] = cubeDims;
  const invZoom = 1 / transformation.zoom;
  const invMapX = buildNearestZoomMap(cubeX, invZoom);
  const invMapY = buildNearestZoomMap(cubeY, invZoom);
  const invMapZ = buildNearestZoomMap(cubeZ, invZoom);

  const sx = invMapX.length;
  const sy = invMapY.length;
  const sz = invMapZ.length;
  const padX = Math.floor(transformation.padX);
  const padY = Math.floor(transformation.padY);
  const padZ = Math.floor(transformation.padZ);
  const xRes = transformation.padX - padX === 0.5 ? 1 : 0;
  const yRes = transformation.padY - padY === 0.5 ? 1 : 0;
  const zRes = transformation.padZ - padZ === 0.5 ? 1 : 0;

  const cx = sx - padX - xRes - padX;
  const cy = sy - padY - yRes - padY;
  const cz = sz - padZ - zRes - padZ;

  const [[xMin], [yMin], [zMin]] = bbox;
  const [ox, oy, oz] = originalSpatialDims;
  const flipX = flipAxes.includes('x');
  const flipY = flipAxes.includes('y');
  const flipZ = flipAxes.includes('z');

  const srcX = new Int32Array(cx);
  const srcY = new Int32Array(cy);
  const srcZ = new Int32Array(cz);
  const dstX = new Int32Array(cx);
  const dstY = new Int32Array(cy);
  const dstZ = new Int32Array(cz);

  for (let x = 0; x < cx; x++) {
    srcX[x] = invMapX[x + padX];
    const gx = x + xMin;
    dstX[x] = flipX ? ox - 1 - gx : gx;
  }
  for (let y = 0; y < cy; y++) {
    srcY[y] = invMapY[y + padY];
    const gy = y + yMin;
    dstY[y] = flipY ? oy - 1 - gy : gy;
  }
  for (let z = 0; z < cz; z++) {
    srcZ[z] = invMapZ[z + padZ];
    const gz = z + zMin;
    dstZ[z] = flipZ ? oz - 1 - gz : gz;
  }

  const cxy = cubeX * cubeY;
  const oxy = ox * oy;
  const oxyz = oxy * oz;

  return {
    originalSpatialDims: [ox, oy, oz],
    nxyz: oxyz,
    mapChannelToOriginal(src3d, dst, dstOffset = 0, scale = 1, applyFlip = true) {
      for (let z = 0; z < cz; z++) {
        const sZ = srcZ[z] * cxy;
        const dZ = dstOffset + (applyFlip ? dstZ[z] : z + zMin) * oxy;
        for (let y = 0; y < cy; y++) {
          const sY = sZ + srcY[y] * cubeX;
          const dY = dZ + (applyFlip ? dstY[y] : y + yMin) * ox;
          if (scale === 1) {
            if (applyFlip) {
              for (let x = 0; x < cx; x++) dst[dY + dstX[x]] = src3d[sY + srcX[x]];
            } else {
              for (let x = 0; x < cx; x++) dst[dY + x + xMin] = src3d[sY + srcX[x]];
            }
          } else {
            if (applyFlip) {
              for (let x = 0; x < cx; x++) dst[dY + dstX[x]] = src3d[sY + srcX[x]] * scale;
            } else {
              for (let x = 0; x < cx; x++) dst[dY + x + xMin] = src3d[sY + srcX[x]] * scale;
            }
          }
        }
      }
    },
  };
}

/**
 * Extract a batch of 2D slices along axis (0='x', 1='y', 2='z') into NCHW Float32Array
 * and apply TractSeg's per-slice global zero-mean unit-variance normalization (eps=1e-7).
 */
export function extractNormalizedSliceBatch(cube, size, nChannels, axis, startSlice, batchSize, outBuf = null) {
  const sliceElems = nChannels * size * size;
  const totalElems = batchSize * sliceElems;
  const batch = outBuf && outBuf.length === totalElems ? outBuf : new Float32Array(totalElems);
  const s2 = size * size;
  const s3 = s2 * size;

  for (let b = 0; b < batchSize; b++) {
    const sIdx = startSlice + b;
    const bOff = b * sliceElems;

    if (axis === 0) {
      for (let c = 0; c < nChannels; c++) {
        const srcC = c * s3 + sIdx;
        const dstC = bOff + c * s2;
        for (let y = 0; y < size; y++) {
          const srcY = srcC + y * size;
          const dstY = dstC + y * size;
          for (let z = 0; z < size; z++) {
            batch[dstY + z] = cube[srcY + z * s2];
          }
        }
      }
    } else if (axis === 1) {
      for (let c = 0; c < nChannels; c++) {
        const srcC = c * s3 + sIdx * size;
        const dstC = bOff + c * s2;
        for (let x = 0; x < size; x++) {
          const srcX = srcC + x;
          const dstX = dstC + x * size;
          for (let z = 0; z < size; z++) {
            batch[dstX + z] = cube[srcX + z * s2];
          }
        }
      }
    } else {
      for (let c = 0; c < nChannels; c++) {
        const srcCZ = c * s3 + sIdx * s2;
        const dstC = bOff + c * s2;
        for (let x = 0; x < size; x++) {
          const dstX = dstC + x * size;
          for (let y = 0; y < size; y++) {
            batch[dstX + y] = cube[srcCZ + y * size + x];
          }
        }
      }
    }

    let sum = 0;
    for (let i = 0; i < sliceElems; i++) {
      sum += batch[bOff + i];
    }
    const mean = sum / sliceElems;
    let varSum = 0;
    for (let i = 0; i < sliceElems; i++) {
      const d = batch[bOff + i] - mean;
      varSum += d * d;
    }
    const invStd = 1 / (Math.sqrt(varSum / sliceElems) + 1e-7);
    for (let i = 0; i < sliceElems; i++) {
      batch[bOff + i] = (batch[bOff + i] - mean) * invStd;
    }
  }

  return batch;
}
