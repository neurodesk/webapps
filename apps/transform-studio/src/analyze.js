import { volume, physical, imageResult } from "@neurodesk/analysis-workspace/volume";
import { table, records, number } from "@neurodesk/analysis-workspace/tables";
import { engine, itkImage, resampled } from "@neurodesk/analysis-workspace/registration";

export function matrix(text) {
  const items = text
    .trim()
    .split(/[\s,]+/)
    .map((v) => number(v, "matrix element"));
  if (items.length !== 16 || items.slice(12).join() !== "0,0,0,1")
    throw new Error("Use a 4×4 affine ending with 0 0 0 1.");
  return [0, 4, 8, 12].map((i) => items.slice(i, i + 4));
}

function inverse(a) {
  const work = a.map((r, i) => [...r, ...a.map((_, j) => Number(i === j))]);
  for (let i = 0; i < 4; i++) {
    let pivot = i;
    for (let j = i + 1; j < 4; j++) if (Math.abs(work[j][i]) > Math.abs(work[pivot][i])) pivot = j;
    [work[i], work[pivot]] = [work[pivot], work[i]];
    const divisor = work[i][i];
    if (Math.abs(divisor) < 1e-12) throw new Error("The affine is singular.");
    work[i] = work[i].map((v) => v / divisor);
    for (let j = 0; j < 4; j++)
      if (j !== i) {
        const factor = work[j][i];
        work[j] = work[j].map((v, k) => v - factor * work[i][k]);
      }
  }
  return work.map((row) => row.slice(4));
}

function multiply(a, b) {
  return a.map((row) => b.map((_, j) => row.reduce((v, x, k) => v + x * b[k][j], 0)));
}

function sample({ dims: [w, h, d], data }, x, y, z, nearest) {
  if (x < -0.5 || x >= w - 0.5 || y < -0.5 || y >= h - 0.5 || z < -0.5 || z >= d - 0.5) return 0;
  if (nearest) return data[Math.round(x) + w * (Math.round(y) + h * Math.round(z))];
  x = Math.max(0, x);
  y = Math.max(0, y);
  z = Math.max(0, z);
  const u = Math.floor(x);
  const v = Math.floor(y);
  const t = Math.floor(z);
  let sum = 0;
  for (let k = 0; k <= 1; k++)
    for (let j = 0; j <= 1; j++)
      for (let i = 0; i <= 1; i++) {
        const index = Math.min(u + i, w - 1) + w * (Math.min(v + j, h - 1) + h * Math.min(t + k, d - 1));
        sum += data[index] * (i ? x - u : 1 - x + u) * (j ? y - v : 1 - y + v) * (k ? z - t : 1 - z + t);
      }
  return sum;
}

// Pull each fixed voxel through the inverse of the moving-to-fixed RAS transform.
export function reslice(source, target, forward, interpolation) {
  const m = multiply(inverse(source.affine), multiply(inverse(forward), target.affine));
  const [w, h, d] = target.dims;
  const data = new Float32Array(w * h * d);
  for (let z = 0; z < d; z++)
    for (let y = 0; y < h; y++) {
      const [x0, y0, z0] = physical(m, 0, y, z);
      for (let x = 0; x < w; x++)
        data[x + w * (y + h * z)] = sample(
          source,
          x0 + x * m[0][0],
          y0 + x * m[1][0],
          z0 + x * m[2][0],
          interpolation === "nearest"
        );
    }
  return data;
}

function landmarkTable({ rows }, transformed) {
  const columns = Object.keys(rows[0]);
  return table(
    "Transformed landmarks",
    columns,
    rows.map((row, i) => {
      const [x, y, z] = transformed[i];
      const result = { ...row, x, y, z };
      return columns.map((k) => result[k]);
    })
  );
}

// ANTs uses pull transforms. Reslice fixed RAS coordinate ramps onto the moving
// grid with the inverse chain to obtain moving-to-fixed RAS coordinates. This
// keeps ITK's centre of rotation and RAS/LPS conversion inside the same engine.
async function mapLandmarks(ants, source, target, transforms, landmarks) {
  const movingIndex = inverse(source.affine);
  const indices = landmarks.xyz.map((point) => physical(movingIndex, ...point));
  for (const point of indices) {
    if (point.some((v, d) => v < 0 || v > source.dims[d] - 1))
      throw new Error("A landmark lies outside the moving image.");
  }
  const fixed = itkImage(source);
  const mapped = indices.map(() => []);
  const [w, h] = target.dims;
  const ramp = new Float32Array(target.data.length);
  for (let axis = 0; axis < 3; axis++) {
    const row = target.affine[axis];
    for (let i = 0; i < ramp.length; i++)
      ramp[i] =
        row[0] * (i % w) + row[1] * (Math.floor(i / w) % h) + row[2] * Math.floor(i / (w * h)) + row[3];
    const result = ants.applyTransforms({
      fixed,
      moving: itkImage({ ...target, data: ramp }),
      transforms,
      interpolation: "linear",
      fill: -1e30,
    });
    const data = await resampled(result, source);
    for (const [i, point] of indices.entries()) {
      const value = sample({ dims: source.dims, data }, ...point, false);
      if (!Number.isFinite(value) || Math.abs(value) > 1e10)
        throw new Error("A landmark maps outside the reference grid.");
      mapped[i].push(value);
    }
  }
  return landmarkTable(landmarks, mapped);
}

export async function analyze(
  { moving, fixed, affine, warp = [], inverseWarp = [], points = [] },
  { interpolation }
) {
  const source = await volume(moving[0]);
  const target = await volume(fixed[0]);
  const tables = {};
  let landmarks;
  if (points.length) {
    const rows = await records(points[0], ["x", "y", "z"]);
    landmarks = { rows, xyz: rows.map((row) => ["x", "y", "z"].map((k) => number(row[k], k))) };
  }
  if (inverseWarp.length && !warp.length) throw new Error("Provide the corresponding forward warp.");
  if (landmarks && warp.length && !inverseWarp.length)
    throw new Error("Provide the inverse warp to map landmarks.");
  let data;
  let method;
  if (/\.mat$/i.test(affine[0].name)) {
    const transforms = [{ name: "affine.mat", bytes: await affine[0].arrayBuffer() }];
    if (warp.length) {
      if (/inverse/i.test(warp[0].name)) throw new Error("Choose the forward ANTs warp.");
      transforms.unshift({
        name: /\.gz$/i.test(warp[0].name) ? "warp.nii.gz" : "warp.nii",
        bytes: await warp[0].arrayBuffer(),
      });
    }
    const ants = await engine();
    try {
      data = await resampled(
        ants.applyTransforms({
          fixed: itkImage(target),
          moving: itkImage(source),
          transforms,
          interpolation,
        }),
        target
      );
      if (landmarks) {
        const reverse = [{ ...transforms.at(-1), invert: true }];
        if (warp.length) {
          reverse.push({
            name: inverseWarp[0].name.toLowerCase().endsWith(".gz") ? "inverse.nii.gz" : "inverse.nii",
            bytes: await inverseWarp[0].arrayBuffer(),
          });
        }
        tables.landmarks = await mapLandmarks(ants, source, target, reverse, landmarks);
      }
    } finally {
      ants.terminate();
    }
    method = warp.length ? "ANTs warp and affine" : "ANTs affine";
  } else {
    if (warp.length) throw new Error("A warp requires the corresponding ANTs affine.");
    if (affine[0].size > 16384) throw new Error("Choose a small RAS text matrix or an ANTs .mat file.");
    const forward = matrix(await affine[0].text());
    data = reslice(source, target, forward, interpolation);
    method = "RAS affine";
    if (landmarks)
      tables.landmarks = landmarkTable(
        landmarks,
        landmarks.xyz.map((point) => physical(forward, ...point))
      );
  }
  tables.metrics = table(
    "Resampling",
    ["method", "interpolation", "nx", "ny", "nz", "landmarks"],
    [[method, interpolation, ...target.dims, tables.landmarks?.rows.length ?? 0]]
  );
  return {
    tables,
    images: { resampled: imageResult("Resampled image", target, data) },
    note: "Outside the moving grid the fill value is zero.",
  };
}
