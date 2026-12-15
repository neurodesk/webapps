// Analytical synthetic tractograms and MRI volumes for quantitative validation
// and deterministic unit/browser/cross-software testing.
//
// Includes known ground-truth categories:
// - Valid arcuate-like, callosal-like, and corticospinal-like trajectories
// - Known spatial outlier streamline
// - Known tight loop streamline
// - Known high-curvature kinked streamline
// - Known long-segment streamline (2 vertices only, crossing midpoint sphere between vertices)
// - Synthetic NIfTI-1 volume with configurable oblique affine and exact linear scalar field

import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { transformPoint } from "../coordinates/affine.js";

function packStreamlines(streamlines) {
  let totalVerts = 0;
  for (const pts of streamlines) totalVerts += pts.length;
  const vertices = new Float32Array(totalVerts * 3);
  const offsets = new Uint32Array(streamlines.length + 1);
  let v = 0;
  for (let s = 0; s < streamlines.length; s += 1) {
    offsets[s] = v;
    const pts = streamlines[s];
    for (let i = 0; i < pts.length; i += 1) {
      vertices[v * 3] = pts[i][0];
      vertices[v * 3 + 1] = pts[i][1];
      vertices[v * 3 + 2] = pts[i][2];
      v += 1;
    }
  }
  offsets[streamlines.length] = v;
  return { vertices, offsets };
}

/**
 * Generate a deterministic synthetic multi-bundle validation tractogram in RAS+ mm.
 * Every streamline's ground-truth role is recorded in `labels` for automated assertions.
 */
export function generateSyntheticTractogram({
  callosalCount = 24,
  cstCount = 24,
  arcuateCount = 20,
  includeAnomalies = true,
} = {}) {
  const streamlines = [];
  const labels = [];
  const groups = {
    Corpus_Callosum: [],
    Corticospinal_L: [],
    Arcuate_L: [],
  };

  // 1. Commissural callosal-like arch (left-right along X, arched in Z).
  for (let i = 0; i < callosalCount; i += 1) {
    const frac = callosalCount > 1 ? i / (callosalCount - 1) - 0.5 : 0;
    const y = -10 + frac * 22;
    const zBase = 16 + Math.sin(frac * Math.PI) * 4;
    const pts = [];
    const steps = 25;
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps;
      const x = -38 + t * 76;
      const arch = Math.sin(t * Math.PI) * 14;
      pts.push([x, y, zBase + arch]);
    }
    groups.Corpus_Callosum.push(streamlines.length);
    streamlines.push(pts);
    labels.push("valid-callosal");
  }

  // 2. Corticospinal-like superior-inferior bundle (left hemisphere, X ~ -22).
  for (let i = 0; i < cstCount; i += 1) {
    const angle = (i / Math.max(1, cstCount)) * Math.PI * 2;
    const r = 3.5 + (i % 3) * 1.5;
    const xOff = Math.cos(angle) * r;
    const yOff = Math.sin(angle) * r;
    const pts = [];
    const steps = 28;
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps;
      const z = -28 + t * 82;
      const x = -22 + xOff + Math.sin(t * Math.PI * 0.5) * 4;
      const y = -14 + yOff + Math.cos(t * Math.PI) * 3;
      pts.push([x, y, z]);
    }
    groups.Corticospinal_L.push(streamlines.length);
    streamlines.push(pts);
    labels.push("valid-cst");
  }

  // 3. Arcuate-like curved fronto-temporal pathway (left hemisphere, X ~ -38).
  for (let i = 0; i < arcuateCount; i += 1) {
    const frac = arcuateCount > 1 ? i / (arcuateCount - 1) - 0.5 : 0;
    const x = -38 + frac * 6;
    const pts = [];
    const steps = 24;
    for (let k = 0; k <= steps; k += 1) {
      const theta = -Math.PI * 0.25 + (k / steps) * Math.PI * 1.15;
      const radius = 20 + frac * 3;
      const y = -12 + Math.cos(theta) * radius;
      const z = 8 + Math.sin(theta) * radius;
      pts.push([x, y, z]);
    }
    groups.Arcuate_L.push(streamlines.length);
    streamlines.push(pts);
    labels.push("valid-arcuate");
  }

  const anomalyIds = {};
  if (includeAnomalies) {
    groups.Anomalies = [];

    // 4a. Spatial outlier far from main bundles.
    anomalyIds.outlier = streamlines.length;
    groups.Anomalies.push(streamlines.length);
    streamlines.push([
      [48, 34, -22],
      [50, 38, -14],
      [52, 42, -6],
      [54, 46, 2],
    ]);
    labels.push("anomaly-outlier");

    // 4b. Closed loop streamline (high tortuosity, nearly zero endpoint distance).
    anomalyIds.loop = streamlines.length;
    groups.Anomalies.push(streamlines.length);
    const loopPts = [];
    for (let k = 0; k <= 24; k += 1) {
      const a = (k / 24) * Math.PI * 2;
      loopPts.push([8 + Math.cos(a) * 10, 12 + Math.sin(a) * 10, 18]);
    }
    streamlines.push(loopPts);
    labels.push("anomaly-loop");

    // 4c. Sharp hairpin kink (turning angle ~160 degrees).
    anomalyIds.kink = streamlines.length;
    groups.Anomalies.push(streamlines.length);
    streamlines.push([
      [-10, 20, 0],
      [0, 20, 0],
      [10, 20, 0],
      [2, 22, 0],
      [-8, 24, 0],
    ]);
    labels.push("anomaly-kink");

    // 4d. Sparse 2-vertex straight segment crossing origin (0, 0, 0) between endpoints (-40,0,0) and (40,0,0).
    // Verifies segment-sphere intersection catches streamlines whose stored vertices lie outside the brush.
    anomalyIds.betweenVertices = streamlines.length;
    groups.Anomalies.push(streamlines.length);
    streamlines.push([
      [-40, 0, 0],
      [40, 0, 0],
    ]);
    labels.push("anomaly-between-vertices");
  }

  const { vertices, offsets } = packStreamlines(streamlines);

  // Synthetic per-streamline weights & per-vertex synthetic scalar.
  const weights = new Float32Array(streamlines.length);
  for (let i = 0; i < streamlines.length; i += 1) {
    weights[i] = labels[i].startsWith("anomaly-") ? 0.25 : 1.0 + (i % 5) * 0.1;
  }
  const vertexCount = offsets[streamlines.length];
  const syntheticFa = new Float32Array(vertexCount);
  for (let v = 0; v < vertexCount; v += 1) {
    const x = vertices[v * 3];
    const y = vertices[v * 3 + 1];
    const z = vertices[v * 3 + 2];
    // Smooth bounded synthetic FA-like field in [0.15, 0.85].
    const r = Math.hypot(x * 0.015, y * 0.015, (z - 10) * 0.015);
    syntheticFa[v] = Math.max(0.15, Math.min(0.85, 0.78 - 0.35 * r));
  }

  const typedGroups = {};
  for (const [k, arr] of Object.entries(groups)) {
    typedGroups[k] = Uint32Array.from(arr);
  }

  return {
    name: "synthetic_validation.tck",
    vertices,
    offsets,
    dpv: { synthetic_fa: syntheticFa },
    dps: { sift2_weight: weights },
    groups: typedGroups,
    weights,
    labels,
    anomalyIds,
  };
}

/**
 * Analytical scalar field f(x, y, z) = a*x + b*y + c*z + d.
 * Linear fields are reproduced EXACTLY by trilinear interpolation inside the grid.
 */
export function analyticalLinearField(x, y, z) {
  return 0.004 * x + 0.003 * y + 0.002 * z + 0.5;
}

/**
 * Generate a synthetic 3D NIfTI-1 scalar volume with an explicit affine (default slightly oblique,
 * non-isotropic) whose intensities equal `valueFn(worldX, worldY, worldZ)` in RAS+ mm.
 */
export function generateSyntheticNifti({
  dims = [48, 56, 48],
  affine = null,
  valueFn = analyticalLinearField,
  description = "TractStudio synthetic validation volume",
} = {}) {
  const defaultAffine = [
    [2.5, 0.15, 0.0, -60.0],
    [-0.12, 2.2, 0.1, -60.0],
    [0.0, -0.08, 2.5, -50.0],
    [0, 0, 0, 1],
  ];
  const mat = affine ?? defaultAffine;
  const [nx, ny, nz] = dims;
  const data = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const [wx, wy, wz] = transformPoint(mat, i, j, k);
        data[i + nx * (j + ny * k)] = valueFn(wx, wy, wz);
      }
    }
  }
  const buffer = writeNiftiVolume({ data, dims, affine: mat, version: 1 }, description);
  return {
    buffer,
    bytes: new Uint8Array(buffer),
    data,
    dims,
    affine: mat,
  };
}
