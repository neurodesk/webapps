/**
 * Deterministic, memory-budgeted automatic CT lung segmentation:
 * 1. Detect superior-inferior axial slice axis via normalized affine direction cosines
 *    so exterior-air flood-fill NEVER seeds superior/inferior volume caps where the trachea exits.
 * 2. Slice-wise 4-connected BFS from the 4 in-plane borders of each axial slice on (HU <= autoUpperHu)
 *    to remove exterior air, then retain internal air in [autoLowerHu, autoUpperHu].
 * 3. 3D 6-connected component labeling keeping the largest component plus the second-largest
 *    component if count2 >= minSecondComponentRatio * count1.
 * 4. Optional slice-wise 4-connected 2D hole filling to include internal vessels and bronchial walls.
 */

// Clear exterior room-air thresholds measured across 5 LIDC/LCTSC chest CTs + severe emphysema variants
// (-90 / -120 HU shift): room air reached through padding has 0.78–0.93 <= -950 HU and 0.037–0.057 > -700 HU,
// whereas even the darkest emphysematous lungs (-120 HU shift) have <= 0.68 <= -950 HU and >= 0.084 > -700 HU.
const ROOM_AIR_LOW_HU = -950;
const ROOM_AIR_MIN_LOW_FRAC = 0.75;
const ROOM_AIR_TISSUE_HU = -700;
const ROOM_AIR_MAX_TISSUE_FRAC = 0.07;
// Fill-touching CT table/residual-exterior cavities (>= 65% <= -900 HU, measured 0.71–0.88 on LIDC scans)
// are dropped only when a strictly LARGER enclosed (!touchesFill) lung component exists, never a small airway.
const EXTERIOR_TABLE_AIR_HU = -900;
const EXTERIOR_TABLE_AIR_FRAC = 0.65;
// Reject degenerate auto-segmentation outputs (e.g. a few isolated speckle voxels when no lung is enclosed).
const MIN_AUTO_LUNG_VOXELS = 64;

/**
 * Determine which array axis (0, 1, or 2) is most closely aligned with the world
 * superior-inferior (Z) axis using normalized direction cosines from the 3x3 affine.
 * Ties break deterministically to axis 2.
 *
 * @param {number[][] | null | undefined} affine 4x4 (or 3x3) NIfTI affine matrix
 * @returns {{ axialAxis: number, maxAbsCosZ: number, isStronglyOblique: boolean }}
 */
export function detectAxialAxis(affine) {
  if (!affine || affine.length < 3) {
    return { axialAxis: 2, maxAbsCosZ: 1, isStronglyOblique: false };
  }
  const cosZ = [0, 0, 0];
  for (let j = 0; j < 3; j++) {
    const a0 = Number(affine[0]?.[j] ?? 0);
    const a1 = Number(affine[1]?.[j] ?? 0);
    const a2 = Number(affine[2]?.[j] ?? 0);
    const norm = Math.hypot(a0, a1, a2);
    cosZ[j] = norm > 0 ? Math.abs(a2) / norm : 0;
  }

  let bestAxis = 2;
  let bestVal = cosZ[2];
  for (const j of [0, 1]) {
    if (cosZ[j] > bestVal + 1e-12) {
      bestVal = cosZ[j];
      bestAxis = j;
    }
  }
  return {
    axialAxis: bestAxis,
    maxAbsCosZ: bestVal,
    isStronglyOblique: bestVal < Math.SQRT1_2 - 1e-6,
  };
}

/**
 * Compute exact physical voxel volume |det(A_3x3)| in mm^3 from a 4x4 affine matrix,
 * or fallback to spacing product dx * dy * dz.
 *
 * @param {number[][] | null | undefined} affine
 * @param {number[] | null | undefined} spacingMm
 * @returns {number}
 */
export function computeVoxelVolumeMm3(affine, spacingMm) {
  if (affine && affine.length >= 3) {
    const a00 = affine[0][0];
    const a01 = affine[0][1];
    const a02 = affine[0][2];
    const a10 = affine[1][0];
    const a11 = affine[1][1];
    const a12 = affine[1][2];
    const a20 = affine[2][0];
    const a21 = affine[2][1];
    const a22 = affine[2][2];
    const det =
      a00 * (a11 * a22 - a12 * a21) -
      a01 * (a10 * a22 - a12 * a20) +
      a02 * (a10 * a21 - a11 * a20);
    const absDet = Math.abs(det);
    if (Number.isFinite(absDet) && absDet > 0) return absDet;
  }
  if (spacingMm && spacingMm.length >= 3) {
    const vol = Math.abs(spacingMm[0] * spacingMm[1] * spacingMm[2]);
    if (Number.isFinite(vol) && vol > 0) return vol;
  }
  throw new Error("Valid NIfTI affine or positive 3D voxel spacing (mm) is required.");
}

/**
 * Map a 2D slice coordinate (u, v) on slice s along axialAxis to flat Fortran-order
 * NIfTI index: x + nx * (y + ny * z).
 */
function sliceGeometry(dims, axialAxis) {
  const [nx, ny, nz] = dims;
  const strideX = 1;
  const strideY = nx;
  const strideZ = nx * ny;
  if (axialAxis === 0) {
    return { nSlices: nx, nu: ny, nv: nz, strideS: strideX, strideU: strideY, strideV: strideZ };
  }
  if (axialAxis === 1) {
    return { nSlices: ny, nu: nx, nv: nz, strideS: strideY, strideU: strideX, strideV: strideZ };
  }
  return { nSlices: nz, nu: nx, nv: ny, strideS: strideZ, strideU: strideX, strideV: strideY };
}

/**
 * Perform deterministic automatic CT lung segmentation on a 3D HU volume.
 *
 * @param {ArrayLike<number>} huData Flat Fortran-order 3D CT array (x + nx*(y + ny*z))
 * @param {[number, number, number]} dims [nx, ny, nz]
 * @param {object} [opts]
 * @param {number[][]} [opts.affine] 4x4 NIfTI affine matrix
 * @param {number} [opts.autoUpperHu=-200] Upper HU cutoff for lung air/parenchyma
 * @param {number} [opts.autoLowerHu=-1050] Lower HU cutoff (excludes scanner FOV padding)
 * @param {number} [opts.minSecondComponentRatio=0.35] Keep 2nd largest 3D component if >= ratio * largest
 * @param {boolean} [opts.fillHoles2d=true] Fill enclosed 2D axial holes (vessels/bronchial walls)
 * @param {(frac: number) => void} [opts.onProgress]
 * @returns {{
 *   mask: Uint8Array,
 *   axialAxis: number,
 *   maxAbsCosZ: number,
 *   isStronglyOblique: boolean,
 *   componentCount: number,
 *   keptComponents: number[],
 *   topComponents: number[],
 *   segmentedVoxels: number,
 * }}
 */
export function segmentLungAuto(huData, dims, opts = {}) {
  const [nx, ny, nz] = dims;
  const nVoxels = nx * ny * nz;
  const autoUpperHu = Number(opts.autoUpperHu ?? -200);
  const autoLowerHu = Number(opts.autoLowerHu ?? -1050);
  const minSecondComponentRatio = Number(opts.minSecondComponentRatio ?? 0.35);
  const fillHoles2d = opts.fillHoles2d !== false && opts.fillHoles2d !== "no";
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

  if (!Number.isFinite(autoUpperHu) || !Number.isFinite(autoLowerHu) || autoLowerHu >= autoUpperHu) {
    throw new Error(
      `Invalid automatic lung HU thresholds: lower (${autoLowerHu}) must be strictly less than upper (${autoUpperHu}).`
    );
  }
  if (!Number.isFinite(minSecondComponentRatio) || minSecondComponentRatio <= 0 || minSecondComponentRatio > 1) {
    throw new Error(`minSecondComponentRatio must be in (0, 1] (got ${minSecondComponentRatio}).`);
  }

  const { axialAxis, maxAbsCosZ, isStronglyOblique } = detectAxialAxis(opts.affine);
  const { nSlices, nu, nv, strideS, strideU, strideV } = sliceGeometry(dims, axialAxis);
  const sliceSize = nu * nv;

  // Step 1: Slice-wise 4-connected exterior-air & exterior-padding removal -> internal air mask.
  // Treats non-finite border voxels (NaN/Inf) and border-connected constant padding (e.g. 0 HU
  // from resampling/registration onto a larger grid, or circular FOV padding set to 0/NaN) as
  // exterior so room air inside the padding is properly flooded and never counted as lung.
  const internal = new Uint8Array(nVoxels);
  const sliceAir = new Uint8Array(sliceSize);
  const sliceFill = new Uint8Array(sliceSize);
  const sliceExt = new Uint8Array(sliceSize);
  const q2d = new Int32Array(sliceSize);
  let internalCount = 0;
  let exteriorFillVoxels = 0;

  const hasBorderRun = (baseS, targetVal) => {
    const minRun = Math.min(6, Math.max(3, Math.min(nu, nv)));
    // Top and bottom rows
    for (const v of [0, nv - 1]) {
      const baseSV = baseS + v * strideV;
      let run = 0;
      for (let u = 0; u < nu; u++) {
        if (huData[baseSV + u * strideU] === targetVal) {
          run++;
          if (run >= minRun) return true;
        } else {
          run = 0;
        }
      }
    }
    // Left and right columns
    for (const u of [0, nu - 1]) {
      const baseSU = baseS + u * strideU;
      let run = 0;
      for (let v = 0; v < nv; v++) {
        if (huData[baseSU + v * strideV] === targetVal) {
          run++;
          if (run >= minRun) return true;
        } else {
          run = 0;
        }
      }
    }
    return false;
  };

  for (let s = 0; s < nSlices; s++) {
    const baseS = s * strideS;
    let qTail = 0;
    sliceFill.fill(0);
    sliceExt.fill(0);

    // Detect border-connected constant non-air padding values on this slice:
    // - exact 0 HU with a contiguous border run (universal resampling/padding fill), or
    // - any constant non-air value shared by all 4 corners with a contiguous border run.
    const fillValues = [];
    if (autoUpperHu < 0 && hasBorderRun(baseS, 0)) {
      fillValues.push(0);
    }
    const c00 = huData[baseS];
    const c10 = huData[baseS + (nu - 1) * strideU];
    const c01 = huData[baseS + (nv - 1) * strideV];
    const c11 = huData[baseS + (nu - 1) * strideU + (nv - 1) * strideV];
    if (
      Number.isFinite(c00)
      && c00 > autoUpperHu
      && c00 === c10
      && c00 === c01
      && c00 === c11
      && !fillValues.includes(c00)
      && hasBorderRun(baseS, c00)
    ) {
      fillValues.push(c00);
    }

    // Phase A: Flood-fill border-connected non-finite voxels and exact constant fill regions.
    let fillTail = 0;
    const hasFill0 = fillValues.length > 0;
    const fill0 = hasFill0 ? fillValues[0] : Number.NaN;
    const hasFill1 = fillValues.length > 1;
    const fill1 = hasFill1 ? fillValues[1] : Number.NaN;

    for (let v = 0; v < nv; v++) {
      const rowOff = v * nu;
      const baseSV = baseS + v * strideV;
      const isBorderV = v === 0 || v === nv - 1;
      for (let u = 0; u < nu; u++) {
        const idx3 = baseSV + u * strideU;
        const h = huData[idx3];
        const isAir = Number.isFinite(h) && h <= autoUpperHu ? 1 : 0;
        const p = rowOff + u;
        sliceAir[p] = isAir;
        if (isBorderV || u === 0 || u === nu - 1) {
          if (!Number.isFinite(h) || (hasFill0 && h === fill0) || (hasFill1 && h === fill1)) {
            sliceFill[p] = 1;
            q2d[fillTail++] = p;
          }
        }
      }
    }

    let fillHead = 0;
    while (fillHead < fillTail) {
      const p = q2d[fillHead++];
      const u = p % nu;
      const v = (p - u) / nu;
      const baseUV = baseS + v * strideV + u * strideU;
      if (u > 0) {
        const np = p - 1;
        if (!sliceFill[np]) {
          const h = huData[baseUV - strideU];
          if (!Number.isFinite(h) || (hasFill0 && h === fill0) || (hasFill1 && h === fill1)) {
            sliceFill[np] = 1;
            q2d[fillTail++] = np;
          }
        }
      }
      if (u + 1 < nu) {
        const np = p + 1;
        if (!sliceFill[np]) {
          const h = huData[baseUV + strideU];
          if (!Number.isFinite(h) || (hasFill0 && h === fill0) || (hasFill1 && h === fill1)) {
            sliceFill[np] = 1;
            q2d[fillTail++] = np;
          }
        }
      }
      if (v > 0) {
        const np = p - nu;
        if (!sliceFill[np]) {
          const h = huData[baseUV - strideV];
          if (!Number.isFinite(h) || (hasFill0 && h === fill0) || (hasFill1 && h === fill1)) {
            sliceFill[np] = 1;
            q2d[fillTail++] = np;
          }
        }
      }
      if (v + 1 < nv) {
        const np = p + nu;
        if (!sliceFill[np]) {
          const h = huData[baseUV + strideV];
          if (!Number.isFinite(h) || (hasFill0 && h === fill0) || (hasFill1 && h === fill1)) {
            sliceFill[np] = 1;
            q2d[fillTail++] = np;
          }
        }
      }
    }
    exteriorFillVoxels += fillTail;

    // Propagate fill adjacency through below-cutoff slice air (e.g. -2048 HU circular scanner borders
    // surrounded by 0/NaN resampling padding) using marker value 2 so exterior room air behind the
    // scanner ring stays tagged touchesFill=true without modifying exteriorFillVoxels or bypassing
    // the 3D lung-preservation rules.
    let belowHead = 0;
    let belowTail = fillTail;
    while (belowHead < belowTail) {
      const p = q2d[belowHead++];
      const u = p % nu;
      const v = (p - u) / nu;
      const baseUV = baseS + v * strideV + u * strideU;
      if (u > 0) {
        const np = p - 1;
        if (!sliceFill[np] && sliceAir[np] && huData[baseUV - strideU] < autoLowerHu) {
          sliceFill[np] = 2;
          q2d[belowTail++] = np;
        }
      }
      if (u + 1 < nu) {
        const np = p + 1;
        if (!sliceFill[np] && sliceAir[np] && huData[baseUV + strideU] < autoLowerHu) {
          sliceFill[np] = 2;
          q2d[belowTail++] = np;
        }
      }
      if (v > 0) {
        const np = p - nu;
        if (!sliceFill[np] && sliceAir[np] && huData[baseUV - strideV] < autoLowerHu) {
          sliceFill[np] = 2;
          q2d[belowTail++] = np;
        }
      }
      if (v + 1 < nv) {
        const np = p + nu;
        if (!sliceFill[np] && sliceAir[np] && huData[baseUV + strideV] < autoLowerHu) {
          sliceFill[np] = 2;
          q2d[belowTail++] = np;
        }
      }
    }

    // Phase B: Seed exterior BFS ONLY from direct slice-border air pixels (identical to unpadded CTs),
    // then flood 4-connectedly through exterior air. Air regions reached ONLY through border padding
    // (`sliceFill`) are tagged instead of blindly flooded away, and discarded in 3D only when they match
    // clear room air (>= 75% <= -950 HU and < 7% > -700 HU) or a smaller table-like cavity next to a larger
    // strictly enclosed lung component.
    for (let v = 0; v < nv; v++) {
      const rowOff = v * nu;
      const isBorderV = v === 0 || v === nv - 1;
      for (let u = 0; u < nu; u++) {
        const p = rowOff + u;
        if (sliceAir[p] && (isBorderV || u === 0 || u === nu - 1)) {
          sliceExt[p] = 1;
          q2d[qTail++] = p;
        }
      }
    }

    let qHead = 0;
    while (qHead < qTail) {
      const p = q2d[qHead++];
      const u = p % nu;
      const v = (p - u) / nu;
      if (u > 0) {
        const np = p - 1;
        if (sliceAir[np] && !sliceExt[np]) {
          sliceExt[np] = 1;
          q2d[qTail++] = np;
        }
      }
      if (u + 1 < nu) {
        const np = p + 1;
        if (sliceAir[np] && !sliceExt[np]) {
          sliceExt[np] = 1;
          q2d[qTail++] = np;
        }
      }
      if (v > 0) {
        const np = p - nu;
        if (sliceAir[np] && !sliceExt[np]) {
          sliceExt[np] = 1;
          q2d[qTail++] = np;
        }
      }
      if (v + 1 < nv) {
        const np = p + nu;
        if (sliceAir[np] && !sliceExt[np]) {
          sliceExt[np] = 1;
          q2d[qTail++] = np;
        }
      }
    }

    // Retain internal air strictly within [autoLowerHu, autoUpperHu].
    // State 1 = internal air not adjacent to border fill; state 3 = internal air 4-adjacent to sliceFill.
    for (let v = 0; v < nv; v++) {
      const rowOff = v * nu;
      const baseSV = baseS + v * strideV;
      for (let u = 0; u < nu; u++) {
        const p = rowOff + u;
        if (sliceAir[p] && !sliceExt[p]) {
          const idx3 = baseSV + u * strideU;
          if (huData[idx3] >= autoLowerHu) {
            const adjFill =
              belowTail > 0 && (
                (u > 0 && sliceFill[p - 1] > 0)
                || (u + 1 < nu && sliceFill[p + 1] > 0)
                || (v > 0 && sliceFill[p - nu] > 0)
                || (v + 1 < nv && sliceFill[p + nu] > 0)
              );
            internal[idx3] = adjFill ? 3 : 1;
            internalCount++;
          }
        }
      }
    }

    if (onProgress && (s & 15) === 0) onProgress(0.35 * ((s + 1) / nSlices));
  }

  if (internalCount === 0) {
    throw new Error(
      "Automatic lung segmentation found no enclosed internal air voxels. " +
        "Check that the volume is HU-calibrated and not cropped open across the chest wall, or supply an anatomical lung mask."
    );
  }

  // Step 2: 3D 6-connected component labeling with compact BFS queue sized only to internalCount!
  // Mark visited voxels in-place: internal[i] = 1 or 3 (unvisited; 3 = touches exterior fill), 2 (visited).
  // Track top-2 component seed indices and sizes so we never need a 200 MB Int32Array label volume!
  const q3d = new Int32Array(internalCount);
  const compRecords = [];
  const nxy = nx * ny;

  for (let i = 0; i < nVoxels; i++) {
    const initState = internal[i];
    if (initState !== 1 && initState !== 3) continue;
    let qHead = 0;
    let qTail = 0;
    let touchesFill = initState === 3;
    const h0 = huData[i];
    let roomAirLowCount = h0 <= ROOM_AIR_LOW_HU ? 1 : 0;
    let roomAirTissueCount = h0 > ROOM_AIR_TISSUE_HU ? 1 : 0;
    let veryLowHuCount = h0 <= EXTERIOR_TABLE_AIR_HU ? 1 : 0;
    internal[i] = 2;
    q3d[qTail++] = i;

    while (qHead < qTail) {
      const idx = q3d[qHead++];
      const x = idx % nx;
      const yz = (idx - x) / nx;
      const y = yz % ny;
      const z = (yz - y) / ny;

      if (x > 0) {
        const nIdx = idx - 1;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
      if (x + 1 < nx) {
        const nIdx = idx + 1;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
      if (y > 0) {
        const nIdx = idx - nx;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
      if (y + 1 < ny) {
        const nIdx = idx + nx;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
      if (z > 0) {
        const nIdx = idx - nxy;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
      if (z + 1 < nz) {
        const nIdx = idx + nxy;
        const st = internal[nIdx];
        if (st === 1 || st === 3) {
          if (st === 3) touchesFill = true;
          const nh = huData[nIdx];
          if (nh <= ROOM_AIR_LOW_HU) roomAirLowCount++;
          if (nh > ROOM_AIR_TISSUE_HU) roomAirTissueCount++;
          if (nh <= EXTERIOR_TABLE_AIR_HU) veryLowHuCount++;
          internal[nIdx] = 2;
          q3d[qTail++] = nIdx;
        }
      }
    }

    const lowAirFrac = roomAirLowCount / qTail;
    const tissueFrac = roomAirTissueCount / qTail;
    // Rule 1: Discard clear exterior room air (>= 75% <= -950 HU and < 7% > -700 HU) reached through padding.
    if (touchesFill && lowAirFrac >= ROOM_AIR_MIN_LOW_FRAC && tissueFrac < ROOM_AIR_MAX_TISSUE_FRAC) {
      continue;
    }

    compRecords.push({
      seed: i,
      size: qTail,
      touchesFill,
      lowAirFrac,
      veryLowHuFrac: veryLowHuCount / qTail,
      tissueFrac,
    });
  }

  if (onProgress) onProgress(0.65);

  // Rule 2: Drop a table-like fill-touching component (>= 65% <= -900 HU) ONLY when a strictly larger
  // enclosed (!touchesFill) component exists (a true lung, never a small enclosed airway or bowel pocket).
  let maxEnclosedSize = 0;
  for (const r of compRecords) {
    if (!r.touchesFill && r.size > maxEnclosedSize) maxEnclosedSize = r.size;
  }
  const filteredRecords = [];
  const droppedFillComponents = [];
  for (const r of compRecords) {
    if (r.touchesFill && r.veryLowHuFrac >= EXTERIOR_TABLE_AIR_FRAC && maxEnclosedSize > r.size) {
      droppedFillComponents.push({
        voxels: r.size,
        lowAirFrac: r.lowAirFrac,
        veryLowHuFrac: r.veryLowHuFrac,
        tissueFrac: r.tissueFrac,
      });
    } else {
      filteredRecords.push(r);
    }
  }

  if (filteredRecords.length === 0) {
    throw new Error(
      "Automatic lung segmentation found no enclosed lung-tissue air voxels after excluding border-padded room air. " +
        "Check that the volume is HU-calibrated, or supply an anatomical lung mask."
    );
  }

  filteredRecords.sort((a, b) => b.size - a.size || a.seed - b.seed);
  const maxSize = filteredRecords[0].size;
  if (maxSize < MIN_AUTO_LUNG_VOXELS) {
    throw new Error(
      `Automatic lung segmentation found only ${maxSize} connected air voxel(s) (minimum ${MIN_AUTO_LUNG_VOXELS}), which is too small to represent a lung volume. Supply an anatomical lung mask.`
    );
  }
  const keptSeeds = [filteredRecords[0].seed];
  const keptComponents = [maxSize];
  if (filteredRecords.length > 1 && filteredRecords[1].size >= maxSize * minSecondComponentRatio) {
    keptSeeds.push(filteredRecords[1].seed);
    keptComponents.push(filteredRecords[1].size);
  }
  const topComponents = filteredRecords.slice(0, 5).map((r) => r.size);

  // Re-flood only the 1 or 2 kept components from internal===2 -> mask===1 (zero extra label array!)
  const mask = new Uint8Array(nVoxels);
  for (const seed of keptSeeds) {
    let qHead = 0;
    let qTail = 0;
    mask[seed] = 1;
    q3d[qTail++] = seed;

    while (qHead < qTail) {
      const idx = q3d[qHead++];
      const x = idx % nx;
      const yz = (idx - x) / nx;
      const y = yz % ny;
      const z = (yz - y) / ny;

      if (x > 0 && internal[idx - 1] === 2 && mask[idx - 1] === 0) {
        mask[idx - 1] = 1;
        q3d[qTail++] = idx - 1;
      }
      if (x + 1 < nx && internal[idx + 1] === 2 && mask[idx + 1] === 0) {
        mask[idx + 1] = 1;
        q3d[qTail++] = idx + 1;
      }
      if (y > 0 && internal[idx - nx] === 2 && mask[idx - nx] === 0) {
        mask[idx - nx] = 1;
        q3d[qTail++] = idx - nx;
      }
      if (y + 1 < ny && internal[idx + nx] === 2 && mask[idx + nx] === 0) {
        mask[idx + nx] = 1;
        q3d[qTail++] = idx + nx;
      }
      if (z > 0 && internal[idx - nxy] === 2 && mask[idx - nxy] === 0) {
        mask[idx - nxy] = 1;
        q3d[qTail++] = idx - nxy;
      }
      if (z + 1 < nz && internal[idx + nxy] === 2 && mask[idx + nxy] === 0) {
        mask[idx + nxy] = 1;
        q3d[qTail++] = idx + nxy;
      }
    }
  }

  if (onProgress) onProgress(0.8);

  // Step 3: Optional slice-wise 2D 4-connected hole filling (matches scipy.ndimage.binary_fill_holes)
  let segmentedVoxels = 0;
  if (fillHoles2d) {
    for (let s = 0; s < nSlices; s++) {
      const baseS = s * strideS;
      let qTail = 0;
      let hasAnyFg = false;
      sliceExt.fill(0);

      for (let v = 0; v < nv; v++) {
        const rowOff = v * nu;
        const baseSV = baseS + v * strideV;
        const isBorderV = v === 0 || v === nv - 1;
        for (let u = 0; u < nu; u++) {
          const mVal = mask[baseSV + u * strideU];
          const p = rowOff + u;
          sliceAir[p] = mVal;
          if (mVal) {
            hasAnyFg = true;
          } else if (isBorderV || u === 0 || u === nu - 1) {
            sliceExt[p] = 1;
            q2d[qTail++] = p;
          }
        }
      }

      if (!hasAnyFg) continue;

      let qHead = 0;
      while (qHead < qTail) {
        const p = q2d[qHead++];
        const u = p % nu;
        const v = (p - u) / nu;
        if (u > 0) {
          const np = p - 1;
          if (!sliceAir[np] && !sliceExt[np]) {
            sliceExt[np] = 1;
            q2d[qTail++] = np;
          }
        }
        if (u + 1 < nu) {
          const np = p + 1;
          if (!sliceAir[np] && !sliceExt[np]) {
            sliceExt[np] = 1;
            q2d[qTail++] = np;
          }
        }
        if (v > 0) {
          const np = p - nu;
          if (!sliceAir[np] && !sliceExt[np]) {
            sliceExt[np] = 1;
            q2d[qTail++] = np;
          }
        }
        if (v + 1 < nv) {
          const np = p + nu;
          if (!sliceAir[np] && !sliceExt[np]) {
            sliceExt[np] = 1;
            q2d[qTail++] = np;
          }
        }
      }

      // Any voxel NOT reached from the 2D border becomes foreground (filled hole)
      for (let v = 0; v < nv; v++) {
        const rowOff = v * nu;
        const baseSV = baseS + v * strideV;
        for (let u = 0; u < nu; u++) {
          const p = rowOff + u;
          if (!sliceExt[p]) {
            mask[baseSV + u * strideU] = 1;
            segmentedVoxels++;
          }
        }
      }
    }
  } else {
    for (let i = 0; i < nVoxels; i++) {
      if (mask[i]) segmentedVoxels++;
    }
  }

  if (onProgress) onProgress(1.0);

  return {
    mask,
    axialAxis,
    maxAbsCosZ,
    isStronglyOblique,
    componentCount: filteredRecords.length,
    keptComponents,
    topComponents,
    segmentedVoxels,
    exteriorFillVoxels,
    droppedFillComponents,
  };
}
