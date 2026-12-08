import { zipSync } from "fflate";
import { mat4Invert, mat4TransformPoint, voxelSpacingFromAffine } from "./geometry.js";
import {
  eigenSym3x3,
  findB0Indices,
  fslVecToRasUnit,
  precomputeDtiOlsPseudoinverse,
} from "./dti.js";

/**
 * Deterministic PRNG (Mulberry32) for reproducible tractography seeding.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic tensor tractography matching MRtrix3 `tckgen -algorithm Tensor_Det`:
 * trilinearly interpolates the 4D DWI signal at each subvoxel step in physical RAS mm,
 * fits the local diffusion tensor via the precomputed OLS pseudoinverse, aligns the
 * principal eigenvector in RAS space, and propagates bidirectionally inside the ROI mask.
 */
export function trackMuscleFibers({
  dwiVol,
  bvals,
  bvecs,
  roiMask,
  select = 1000,
  faCutoff = 0.1,
  maxAngleDeg = 60,
  stepSizeMm = null,
  minLengthMm = null,
  maxLengthMm = null,
  seed = 1337,
  maxAttemptsFactor = 200,
  onProgress = null,
} = {}) {
  const [nx, ny, nz] = dwiVol.dims;
  const nt = dwiVol.dims[3] ?? 1;
  if (nt < 7) throw new Error("Tractography requires 4D DWI with at least 7 volumes.");

  const spacing = voxelSpacingFromAffine(dwiVol.affine);
  // MRtrix uses the mean voxel size for anisotropic grids
  const meanVox = (spacing[0] + spacing[1] + spacing[2]) / 3;
  const step = stepSizeMm ?? Math.max(0.2, 0.1 * meanVox);
  const minLen = minLengthMm ?? 5 * meanVox;
  const maxLen = maxLengthMm ?? 100 * meanVox;
  const maxStepsOneWay = Math.max(4, Math.ceil(maxLen / step));
  const cosMaxAngle = Math.cos((maxAngleDeg * Math.PI) / 180);

  const invAffine = mat4Invert(dwiVol.affine);
  const pinv = precomputeDtiOlsPseudoinverse(bvals, bvecs);
  const b0Idx = findB0Indices(bvals);
  if (!b0Idx.length) throw new Error("Tractography requires at least one b0 volume.");

  const sliceSize = nx * ny;
  const volSize = sliceSize * nz;
  const maskData = roiMask.data;
  const dwiData = dwiVol.data;

  // Collect all ROI voxel indices for uniform random seeding
  const seedVoxels = [];
  for (let i = 0; i < volSize; i++) {
    if (maskData[i] > 0.5) seedVoxels.push(i);
  }
  if (seedVoxels.length === 0) {
    return {
      streamlines: [],
      accepted: 0,
      attempted: 0,
      roiVoxels: 0,
      stepSizeMm: step,
      minLengthMm: minLen,
      maxLengthMm: maxLen,
      faCutoff,
    };
  }

  const rng = mulberry32(seed);
  const logSig = new Float64Array(nt);
  const interpSig = new Float64Array(nt);

  // Sample local tensor principal direction (RAS unit vector) and FA at RAS point (rx, ry, rz)
  function sampleDirectionAndFa(rx, ry, rz) {
    const vx = invAffine[0] * rx + invAffine[1] * ry + invAffine[2] * rz + invAffine[3];
    const vy = invAffine[4] * rx + invAffine[5] * ry + invAffine[6] * rz + invAffine[7];
    const vz = invAffine[8] * rx + invAffine[9] * ry + invAffine[10] * rz + invAffine[11];

    const ri = Math.round(vx);
    const rj = Math.round(vy);
    const rk = Math.round(vz);
    if (ri < 0 || ri >= nx || rj < 0 || rj >= ny || rk < 0 || rk >= nz) return null;
    if (maskData[rk * sliceSize + rj * nx + ri] <= 0.5) return null;

    const cx = Math.max(0, Math.min(nx - 1, vx));
    const cy = Math.max(0, Math.min(ny - 1, vy));
    const cz = Math.max(0, Math.min(nz - 1, vz));
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const z0 = Math.floor(cz);
    const x1 = Math.min(x0 + 1, nx - 1);
    const y1 = Math.min(y0 + 1, ny - 1);
    const z1 = Math.min(z0 + 1, nz - 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const fz = cz - z0;

    const w000 = (1 - fx) * (1 - fy) * (1 - fz);
    const w100 = fx * (1 - fy) * (1 - fz);
    const w010 = (1 - fx) * fy * (1 - fz);
    const w110 = fx * fy * (1 - fz);
    const w001 = (1 - fx) * (1 - fy) * fz;
    const w101 = fx * (1 - fy) * fz;
    const w011 = (1 - fx) * fy * fz;
    const w111 = fx * fy * fz;

    const z0Off = z0 * sliceSize;
    const z1Off = z1 * sliceSize;
    const y0Off = y0 * nx;
    const y1Off = y1 * nx;
    const i000 = z0Off + y0Off + x0;
    const i100 = z0Off + y0Off + x1;
    const i010 = z0Off + y1Off + x0;
    const i110 = z0Off + y1Off + x1;
    const i001 = z1Off + y0Off + x0;
    const i101 = z1Off + y0Off + x1;
    const i011 = z1Off + y1Off + x0;
    const i111 = z1Off + y1Off + x1;

    for (let k = 0; k < nt; k++) {
      const tOff = k * volSize;
      const val =
        dwiData[tOff + i000] * w000 + dwiData[tOff + i100] * w100 +
        dwiData[tOff + i010] * w010 + dwiData[tOff + i110] * w110 +
        dwiData[tOff + i001] * w001 + dwiData[tOff + i101] * w101 +
        dwiData[tOff + i011] * w011 + dwiData[tOff + i111] * w111;
      interpSig[k] = val > 0 ? val : 0;
    }

    let b0Sum = 0;
    for (const k of b0Idx) b0Sum += interpSig[k];
    const meanB0 = b0Sum / b0Idx.length;
    if (!(meanB0 > 0)) return null;

    const floorSig = Math.max(1e-6, meanB0 * 1e-4);
    for (let k = 0; k < nt; k++) {
      logSig[k] = Math.log(Math.max(interpSig[k], floorSig));
    }

    let dxx = 0, dxy = 0, dxz = 0, dyy = 0, dyz = 0, dzz = 0;
    const p1 = 1 * nt, p2 = 2 * nt, p3 = 3 * nt, p4 = 4 * nt, p5 = 5 * nt, p6 = 6 * nt;
    for (let k = 0; k < nt; k++) {
      const y = logSig[k];
      dxx += pinv[p1 + k] * y;
      dxy += pinv[p2 + k] * y;
      dxz += pinv[p3 + k] * y;
      dyy += pinv[p4 + k] * y;
      dyz += pinv[p5 + k] * y;
      dzz += pinv[p6 + k] * y;
    }

    const eig = eigenSym3x3(dxx, dxy, dxz, dyy, dyz, dzz);
    const l1 = Math.max(0, eig.values[0]);
    const l2 = Math.max(0, eig.values[1]);
    const l3 = Math.max(0, eig.values[2]);
    const denom = l1 * l1 + l2 * l2 + l3 * l3;
    if (!(denom > 1e-18)) return null;

    const md = (l1 + l2 + l3) / 3;
    const num = (l1 - md) * (l1 - md) + (l2 - md) * (l2 - md) + (l3 - md) * (l3 - md);
    const fa = Math.min(1, Math.max(0, Math.sqrt((1.5 * num) / denom)));
    if (fa < faCutoff) return null;

    const dir = fslVecToRasUnit(eig.vectors[0][0], eig.vectors[0][1], eig.vectors[0][2], dwiVol.affine);
    if (dir[0] === 0 && dir[1] === 0 && dir[2] === 0) return null;
    return { dir, fa };
  }

  function traceOneWay(startX, startY, startZ, initDir) {
    const pts = [];
    let px = startX;
    let py = startY;
    let pz = startZ;
    let dx = initDir[0];
    let dy = initDir[1];
    let dz = initDir[2];

    for (let s = 0; s < maxStepsOneWay; s++) {
      // Midpoint RK2 step for smooth curvature accuracy
      const mx = px + 0.5 * step * dx;
      const my = py + 0.5 * step * dy;
      const mz = pz + 0.5 * step * dz;
      const mid = sampleDirectionAndFa(mx, my, mz);
      let stepDx = dx;
      let stepDy = dy;
      let stepDz = dz;
      if (mid) {
        let mdx = mid.dir[0];
        let mdy = mid.dir[1];
        let mdz = mid.dir[2];
        const dotMid = mdx * dx + mdy * dy + mdz * dz;
        if (dotMid < 0) {
          mdx = -mdx;
          mdy = -mdy;
          mdz = -mdz;
        }
        if (Math.abs(dotMid) >= cosMaxAngle) {
          stepDx = mdx;
          stepDy = mdy;
          stepDz = mdz;
        }
      }

      const nxPos = px + step * stepDx;
      const nyPos = py + step * stepDy;
      const nzPos = pz + step * stepDz;

      const sample = sampleDirectionAndFa(nxPos, nyPos, nzPos);
      if (!sample) break;

      let ndx = sample.dir[0];
      let ndy = sample.dir[1];
      let ndz = sample.dir[2];
      const dot = ndx * stepDx + ndy * stepDy + ndz * stepDz;
      if (dot < 0) {
        ndx = -ndx;
        ndy = -ndy;
        ndz = -ndz;
      }
      if (Math.abs(dot) < cosMaxAngle) break;

      pts.push(nxPos, nyPos, nzPos);
      px = nxPos;
      py = nyPos;
      pz = nzPos;
      dx = ndx;
      dy = ndy;
      dz = ndz;
    }
    return pts;
  }

  const streamlines = [];
  const maxAttempts = Math.max(select * maxAttemptsFactor, 5000);
  let attempted = 0;

  while (streamlines.length < select && attempted < maxAttempts) {
    attempted++;
    const vIdx = seedVoxels[Math.floor(rng() * seedVoxels.length)];
    const k = Math.floor(vIdx / sliceSize);
    const rem = vIdx - k * sliceSize;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;

    // Random subvoxel jitter in [-0.5, +0.5]
    const sx = i + (rng() - 0.5);
    const sy = j + (rng() - 0.5);
    const sz = k + (rng() - 0.5);
    const [rx, ry, rz] = mat4TransformPoint(dwiVol.affine, sx, sy, sz);

    const seedSample = sampleDirectionAndFa(rx, ry, rz);
    if (!seedSample) continue;

    const fwd = traceOneWay(rx, ry, rz, seedSample.dir);
    const bwd = traceOneWay(rx, ry, rz, [-seedSample.dir[0], -seedSample.dir[1], -seedSample.dir[2]]);

    const nBwd = bwd.length / 3;
    const nFwd = fwd.length / 3;
    const totalPts = nBwd + 1 + nFwd;
    const totalLen = (totalPts - 1) * step;
    if (totalLen < minLen || totalLen > maxLen || totalPts < 2) continue;

    const line = new Float32Array(totalPts * 3);
    let outIdx = 0;
    for (let p = nBwd - 1; p >= 0; p--) {
      line[outIdx++] = bwd[p * 3];
      line[outIdx++] = bwd[p * 3 + 1];
      line[outIdx++] = bwd[p * 3 + 2];
    }
    line[outIdx++] = rx;
    line[outIdx++] = ry;
    line[outIdx++] = rz;
    for (let p = 0; p < nFwd; p++) {
      line[outIdx++] = fwd[p * 3];
      line[outIdx++] = fwd[p * 3 + 1];
      line[outIdx++] = fwd[p * 3 + 2];
    }

    streamlines.push(line);
    if (onProgress && streamlines.length % 100 === 0) {
      onProgress(streamlines.length / select);
    }
  }

  return {
    streamlines,
    accepted: streamlines.length,
    attempted,
    roiVoxels: seedVoxels.length,
    stepSizeMm: step,
    minLengthMm: minLen,
    maxLengthMm: maxLen,
    faCutoff,
  };
}

/**
 * Serialize streamlines (array of Float32Array [x0,y0,z0,...] in RAS mm) into MRtrix3 .tck format.
 */
export function writeTck(streamlines, metadata = {}) {
  const count = streamlines.length;
  const metaLines = [
    "mrtrix tracks",
    "datatype: Float32LE",
    `count: ${count}`,
  ];
  for (const [k, v] of Object.entries(metadata)) {
    if (v !== undefined && v !== null) metaLines.push(`${k}: ${v}`);
  }

  // Compute deterministic 4-byte-aligned byte offset in O(1) without leading zeros (avoiding octal parsers)
  const enc = new TextEncoder();
  const basePrefix = `${metaLines.join("\n")}\nfile: . `;
  const suffix = "\nEND\n";
  const minLen = enc.encode(basePrefix).length + 10 + enc.encode(suffix).length;
  const alignedOffset = Math.ceil(minLen / 4) * 4;
  const headerCore = enc.encode(`${basePrefix}${alignedOffset}${suffix}`);
  const headerBytes = new Uint8Array(alignedOffset);
  headerBytes.set(headerCore, 0);
  headerBytes.fill(0x20, headerCore.length); // ASCII space padding after END\n

  let totalFloats = 3; // terminal [Inf, Inf, Inf]
  for (const line of streamlines) totalFloats += line.length + 3; // + [NaN, NaN, NaN]

  const out = new Uint8Array(headerBytes.length + totalFloats * 4);
  out.set(headerBytes, 0);
  const view = new DataView(out.buffer, headerBytes.length);
  let pos = 0;

  for (const line of streamlines) {
    for (let i = 0; i < line.length; i++) {
      view.setFloat32(pos, line[i], true);
      pos += 4;
    }
    view.setFloat32(pos, NaN, true); pos += 4;
    view.setFloat32(pos, NaN, true); pos += 4;
    view.setFloat32(pos, NaN, true); pos += 4;
  }
  view.setFloat32(pos, Infinity, true); pos += 4;
  view.setFloat32(pos, Infinity, true); pos += 4;
  view.setFloat32(pos, Infinity, true);

  return out;
}

/**
 * Serialize streamlines into legacy ASCII VTK POLYDATA (.vtk) for 3D Slicer / ParaView.
 */
export function writeVtkPolyData(streamlines, title = "LimbStack MRI Muscle Fibre Tracts") {
  const headerTitle = /SPACE\s*=\s*(?:RAS|LPS)/i.test(title) ? title : `${title} SPACE=RAS`;
  let totalPoints = 0;
  let totalLineInts = 0;
  for (const line of streamlines) {
    const nPts = line.length / 3;
    totalPoints += nPts;
    totalLineInts += nPts + 1;
  }

  const chunks = [
    "# vtk DataFile Version 3.0\n",
    `${headerTitle}\n`,
    "ASCII\n",
    "DATASET POLYDATA\n",
    `POINTS ${totalPoints} float\n`,
  ];

  for (const line of streamlines) {
    const lines = [];
    for (let i = 0; i < line.length; i += 3) {
      lines.push(`${line[i].toFixed(4)} ${line[i + 1].toFixed(4)} ${line[i + 2].toFixed(4)}`);
    }
    chunks.push(`${lines.join("\n")}\n`);
  }

  chunks.push(`LINES ${streamlines.length} ${totalLineInts}\n`);
  let ptOffset = 0;
  for (const line of streamlines) {
    const nPts = line.length / 3;
    const indices = new Array(nPts + 1);
    indices[0] = nPts;
    for (let p = 0; p < nPts; p++) indices[p + 1] = ptOffset + p;
    chunks.push(`${indices.join(" ")}\n`);
    ptOffset += nPts;
  }

  return new TextEncoder().encode(chunks.join(""));
}

/**
 * Serialize streamlines (in RAS mm) into the TRX zip archive specification (.trx).
 */
export function writeTrx(streamlines, refGrid) {
  let totalVerts = 0;
  for (const line of streamlines) totalVerts += line.length / 3;

  const positions = new Float32Array(totalVerts * 3);
  const offsets = new BigUint64Array(streamlines.length + 1);

  let vCursor = 0;
  for (let s = 0; s < streamlines.length; s++) {
    offsets[s] = BigInt(vCursor);
    const line = streamlines[s];
    positions.set(line, vCursor * 3);
    vCursor += line.length / 3;
  }
  offsets[streamlines.length] = BigInt(vCursor);

  const a = refGrid.affine;
  const header = {
    DIMENSIONS: [refGrid.dims[0], refGrid.dims[1], refGrid.dims[2]],
    VOXEL_TO_RASMM: [
      [a[0], a[1], a[2], a[3]],
      [a[4], a[5], a[6], a[7]],
      [a[8], a[9], a[10], a[11]],
      [0, 0, 0, 1],
    ],
    NB_VERTICES: totalVerts,
    NB_STREAMLINES: streamlines.length,
  };

  return zipSync(
    {
      "header.json": new TextEncoder().encode(JSON.stringify(header)),
      "positions.3.float32": new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
      "offsets.uint64": new Uint8Array(offsets.buffer, offsets.byteOffset, offsets.byteLength),
    },
    { level: 0 },
  );
}
