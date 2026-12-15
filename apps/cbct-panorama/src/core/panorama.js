// Pure, DOM-independent CBCT curved panoramic MPR and perpendicular buccal-lingual
// cross-section reconstruction engine, metrics, and export serializers.
import {
  buildCurvedMpr,
  encodeNiftiGz,
  extractObliqueSlice,
  norm3,
  resampleArchSpline3d,
  voxelToWorld,
} from "@neurodesk/dental-core/volume3d";
import { encodeRgbaToPng, sliceToRgba } from "@neurodesk/dental-core/mprViewer";
import { buildCsv, buildProvenanceReport, DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import {
  APP,
  LIMITS,
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  REFERENCE_MANDIBLE_ARCH_MM,
  validateArchControlPoints,
} from "../config.js";

const DEFAULT_FILL_HU = -1000;
const BONE_THRESHOLD_HU = 300;
const MAX_CROSS_SECTIONS = 80;
const MAX_PANORAMA_AXIS_PX = LIMITS.maxArchSamples - 1;

function checkAbort(signal) {
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.name = "AbortError";
    throw err;
  }
}

export function isReferenceMandiblePhantom(filename, sha256) {
  return filename === PHANTOM_FILENAME && sha256 === PHANTOM_SHA256;
}

export function cloneArchPoints(points) {
  return points.map(([x, y, z]) => [Number(x), Number(y), Number(z)]);
}

export function getReferenceMandibleArchMm() {
  return cloneArchPoints(REFERENCE_MANDIBLE_ARCH_MM);
}

/**
 * Compute world-space bounding box [minX..maxX, minY..maxY, minZ..maxZ] in mm
 * across all 8 voxel corners so rotated or flipped affines are handled accurately.
 */
export function volumeWorldBounds(vol) {
  const [nx, ny, nz] = vol.dims;
  const xs = [0, Math.max(0, nx - 1)];
  const ys = [0, Math.max(0, ny - 1)];
  const zs = [0, Math.max(0, nz - 1)];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const i of xs) {
    for (const j of ys) {
      for (const k of zs) {
        const [x, y, z] = voxelToWorld(vol.affine, i, j, k);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    centerX: 0.5 * (minX + maxX),
    centerY: 0.5 * (minY + maxY),
    centerZ: 0.5 * (minZ + maxZ),
    extentX: Math.max(1e-3, maxX - minX),
    extentY: Math.max(1e-3, maxY - minY),
    extentZ: Math.max(1e-3, maxZ - minZ),
  };
}

/**
 * Initialize 7 editable U-shaped arch control points cleanly centered in the
 * mid-axial plane of an arbitrary CBCT volume (ordered right -> anterior -> left).
 */
export function buildDefaultArchControlPoints(vol) {
  const bounds = volumeWorldBounds(vol);
  const midK = Math.floor((vol.dims[2] - 1) / 2);
  const midWorld = voxelToWorld(
    vol.affine,
    (vol.dims[0] - 1) * 0.5,
    (vol.dims[1] - 1) * 0.5,
    midK,
  );
  const rx = Math.max(4, bounds.extentX * 0.28);
  const ry = Math.max(4, bounds.extentY * 0.26);
  const cy = bounds.centerY - ry * 0.25;
  const angles = [0.25, 0.62, 1.04, Math.PI * 0.5, Math.PI - 1.04, Math.PI - 0.62, Math.PI - 0.25];
  return angles.map((theta) => [
    Number((bounds.centerX + rx * Math.cos(theta)).toFixed(2)),
    Number((cy + ry * Math.sin(theta)).toFixed(2)),
    Number(midWorld[2].toFixed(2)),
  ]);
}

export function describeArchOrigin(origin) {
  switch (origin) {
    case "reference-phantom":
      return "Reference mandible phantom arch spline (auto-applied after filename and SHA-256 verification).";
    case "user-edited":
      return "User-edited arch spline on the axial CBCT plane.";
    case "parameter-supplied":
      return "Arch spline supplied via archPointsJson automation parameter.";
    default:
      return "Default centered mid-axial arch spline (not manually edited).";
  }
}

function axisLabelsFromVector(vec) {
  const ax = Math.abs(vec[0]);
  const ay = Math.abs(vec[1]);
  const az = Math.abs(vec[2]);
  if (ax >= ay && ax >= az) {
    return vec[0] >= 0 ? { neg: "L", pos: "R" } : { neg: "R", pos: "L" };
  }
  if (ay >= az) {
    return vec[1] >= 0 ? { neg: "P", pos: "A" } : { neg: "A", pos: "P" };
  }
  return vec[2] >= 0 ? { neg: "I", pos: "S" } : { neg: "S", pos: "I" };
}

/**
 * Derive anatomical orientation labels for the axial display panel (where +col = +i
 * and upward = +j) from the volume's RAS+ affine matrix.
 */
export function deriveAxialOrientationLabels(affine) {
  if (!Array.isArray(affine) || affine.length < 12) {
    return { left: "L", right: "R", top: "A", bottom: "P" };
  }
  const horiz = axisLabelsFromVector([affine[0], affine[4], affine[8]]);
  const vert = axisLabelsFromVector([affine[1], affine[5], affine[9]]);
  return {
    left: horiz.neg,
    right: horiz.pos,
    top: vert.pos,
    bottom: vert.neg,
  };
}

/**
 * Derive left/right patient orientation labels for the curved panoramic panel
 * from the arch start and end points in RAS+ patient space (+X = Right, -X = Left).
 */
export function derivePanoramaEndLabels(samples) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return { left: "R", right: "L" };
  }
  const first = samples[0].point;
  const last = samples[samples.length - 1].point;
  return last[0] - first[0] <= 0 ? { left: "R", right: "L" } : { left: "L", right: "R" };
}

/**
 * Select a bounded physical resampling step (mm) respecting anisotropic voxel
 * spacing while keeping panoramic output dimensions interactive.
 */
export function resolveResampleStepMm(vol, controlPointsMm, requestedStepMm = null) {
  const validated = validateArchControlPoints(controlPointsMm);
  const { totalLengthMm } = resampleArchSpline3d(validated, 1.0, {
    maxLengthMm: LIMITS.maxArchLengthMm,
    maxSamples: LIMITS.maxArchSamples,
  });
  if (Number.isFinite(requestedStepMm) && requestedStepMm > 0) {
    const step = Math.max(0.1, Number(requestedStepMm));
    const expectedSamples = Math.max(2, Math.round(totalLengthMm / step) + 1);
    if (expectedSamples > LIMITS.maxArchSamples) {
      throw new Error(
        `Arch sample count (${expectedSamples}) exceeds the ${LIMITS.maxArchSamples} sample safety limit.`,
      );
    }
    return step;
  }
  const minSpacing = Math.min(...vol.spacing.filter((s) => Number.isFinite(s) && s > 0));
  let stepMm = Math.max(0.25, Math.min(0.6, Number((minSpacing * 0.625).toFixed(2))));
  const bounds = volumeWorldBounds(vol);
  const maxSpan = Math.max(totalLengthMm, bounds.extentZ);
  const maxIntervals = Math.min(MAX_PANORAMA_AXIS_PX, LIMITS.maxArchSamples - 1);
  if (Math.round(maxSpan / stepMm) > maxIntervals) {
    // Round UP to 3 decimal places so Math.round(totalLengthMm / stepMm) + 1 never exceeds maxArchSamples
    stepMm = Math.ceil((maxSpan / maxIntervals) * 1000) / 1000;
  }
  return stepMm;
}

/**
 * Compute display Window Width / Window Center for the panoramic MPR slice.
 * Ray-sum mode integrates max(0, HU - fillValue) * stepMm across the slab thickness,
 * so the display window scales proportionally by effective slab thickness.
 */
export function computePanoramaDisplayWindow({
  windowWidth = 2500,
  windowLevel = 500,
  slabMode = "raysum",
  slabThicknessMm = 8,
  stepMm = 0.5,
  fillValue = DEFAULT_FILL_HU,
}) {
  const slabSteps =
    slabThicknessMm > stepMm * 0.5 ? Math.max(1, Math.round(slabThicknessMm / stepMm)) : 1;
  if (slabMode === "raysum" && slabSteps > 1) {
    const effThickness = slabSteps * stepMm;
    return {
      windowWidth: Math.max(1, windowWidth * effThickness),
      windowCenter: Math.max(0, windowLevel - fillValue) * effThickness,
    };
  }
  return {
    windowWidth: Math.max(1, windowWidth),
    windowCenter: windowLevel,
  };
}

function interpolateArchSample(samples, targetArcMm) {
  if (samples.length === 1 || targetArcMm <= samples[0].arcMm) {
    return samples[0];
  }
  const last = samples[samples.length - 1];
  if (targetArcMm >= last.arcMm) {
    return last;
  }
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].arcMm <= targetArcMm) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-9, b.arcMm - a.arcMm);
  const frac = Math.max(0, Math.min(1, (targetArcMm - a.arcMm) / span));
  const lerp3 = (u, v) => [
    u[0] + (v[0] - u[0]) * frac,
    u[1] + (v[1] - u[1]) * frac,
    u[2] + (v[2] - u[2]) * frac,
  ];
  const tangent = norm3(lerp3(a.tangent, b.tangent));
  // Preserve resampleArchSpline3d's centroid-oriented outward buccal normal while
  // keeping the normal orthogonal to the interpolated tangent in XY.
  const interpNormal = norm3(lerp3(a.normal, b.normal));
  const refNormal =
    interpNormal[0] === 0 && interpNormal[1] === 0 ? a.normal : interpNormal;
  const baseNormal = norm3([tangent[1], -tangent[0], 0]);
  let normal;
  if (baseNormal[0] === 0 && baseNormal[1] === 0) {
    normal = refNormal;
  } else {
    const sign = baseNormal[0] * refNormal[0] + baseNormal[1] * refNormal[1] < 0 ? -1 : 1;
    normal = [baseNormal[0] * sign, baseNormal[1] * sign, 0];
  }
  return {
    point: lerp3(a.point, b.point),
    tangent,
    normal,
    arcMm: targetArcMm,
  };
}

function summarizeSliceStats(data) {
  let minHu = Infinity;
  let maxHu = -Infinity;
  let sum = 0;
  let boneCount = 0;
  const n = data.length;
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (v < minHu) minHu = v;
    if (v > maxHu) maxHu = v;
    sum += v;
    if (v >= BONE_THRESHOLD_HU) boneCount++;
  }
  return {
    minHu: Number.isFinite(minHu) ? Number(minHu.toFixed(1)) : 0,
    meanHu: n > 0 ? Number((sum / n).toFixed(1)) : 0,
    maxHu: Number.isFinite(maxHu) ? Number(maxHu.toFixed(1)) : 0,
    boneFraction: n > 0 ? Number((boneCount / n).toFixed(4)) : 0,
  };
}

/**
 * Reconstruct the curved panoramic MPR and perpendicular buccal-lingual
 * cross-sections along `controlPointsMm` in patient-space millimetres.
 */
export function reconstructCbctPanorama(
  vol,
  controlPointsMm,
  {
    slabThicknessMm = 8,
    slabMode = "raysum",
    crossSectionSpacingMm = 4,
    crossSectionWidthMm = 24,
    crossSectionHeightMm = 28,
    stepMm = null,
    fillValue = DEFAULT_FILL_HU,
    archOrigin = "default-centered",
    signal = null,
    onProgress = null,
  } = {},
) {
  checkAbort(signal);
  const validatedControlPoints = validateArchControlPoints(controlPointsMm);

  const resolvedStepMm = resolveResampleStepMm(vol, validatedControlPoints, stepMm);
  onProgress?.(0.1, "Resampling arch spline and building curved panoramic MPR…");

  const panorama = buildCurvedMpr(vol, validatedControlPoints, {
    stepMm: resolvedStepMm,
    slabThicknessMm,
    slabMode,
    fillValue,
    signal,
  });
  checkAbort(signal);

  const totalArchLengthMm = Number(panorama.totalLengthMm.toFixed(2));
  const rawCount =
    Math.floor((panorama.totalLengthMm + 1e-6) / Math.max(0.5, crossSectionSpacingMm)) + 1;
  const sectionCount = Math.max(2, Math.min(MAX_CROSS_SECTIONS, rawCount));
  const effectiveSpacingMm =
    rawCount > MAX_CROSS_SECTIONS
      ? panorama.totalLengthMm / (sectionCount - 1)
      : crossSectionSpacingMm;

  const widthPx = Math.max(4, Math.round(crossSectionWidthMm / resolvedStepMm) + 1);
  const heightPx = Math.max(4, Math.round(crossSectionHeightMm / resolvedStepMm) + 1);
  const crossSections = [];

  for (let idx = 0; idx < sectionCount; idx++) {
    checkAbort(signal);
    const arcMm =
      idx === sectionCount - 1 && rawCount > MAX_CROSS_SECTIONS
        ? panorama.totalLengthMm
        : Math.min(panorama.totalLengthMm, idx * effectiveSpacingMm);
    const sample = interpolateArchSample(panorama.samples, arcMm);

    // +u = buccal (+normal), +v = inferior ([0, 0, -1]) so superior (+z) is at top.
    const oblique = extractObliqueSlice(vol, {
      centerMm: sample.point,
      uAxisMm: sample.normal,
      vAxisMm: [0, 0, -1],
      nAxisMm: sample.tangent,
      widthPx,
      heightPx,
      stepMm: resolvedStepMm,
      slabThicknessMm: 0,
      slabMode: "mean",
      fillValue,
    });
    const stats = summarizeSliceStats(oblique.data);
    crossSections.push({
      index: idx,
      arcMm: Number(arcMm.toFixed(2)),
      centerMm: sample.point.map((c) => Number(c.toFixed(2))),
      tangent: sample.tangent.map((c) => Number(c.toFixed(4))),
      normal: sample.normal.map((c) => Number(c.toFixed(4))),
      widthPx: oblique.width,
      heightPx: oblique.height,
      stepMm: resolvedStepMm,
      widthMm: Number(crossSectionWidthMm),
      heightMm: Number(crossSectionHeightMm),
      data: oblique.data,
      stats,
    });

    if (idx % 4 === 0 || idx === sectionCount - 1) {
      const frac = 0.55 + 0.35 * ((idx + 1) / sectionCount);
      onProgress?.(
        frac,
        `Extracting perpendicular cross-section ${idx + 1} / ${sectionCount}…`,
      );
    }
  }

  const activeCrossSectionIndex = Math.floor(crossSections.length / 2);
  const activeSection = crossSections[activeCrossSectionIndex];

  const metrics = {
    totalArchLengthMm,
    crossSectionCount: crossSections.length,
    effectiveCrossSectionSpacingMm: Number(effectiveSpacingMm.toFixed(2)),
    activeCrossSectionIndex,
    activeArcMm: activeSection.arcMm,
    crossSectionWidthMm: Number(crossSectionWidthMm),
    crossSectionHeightMm: Number(crossSectionHeightMm),
    slabThicknessMm: Number(slabThicknessMm),
    slabMode,
    resampleStepMm: resolvedStepMm,
    panoramaDims: [panorama.width, panorama.height],
    panoramaZRangeMm: [Number(panorama.zMinMm.toFixed(2)), Number(panorama.zMaxMm.toFixed(2))],
    volumeDims: [...vol.dims],
    volumeSpacingMm: vol.spacing.map((s) => Number(s.toFixed(4))),
    affineSource: vol.affineSource,
    archControlPointCount: controlPointsMm.length,
    archOrigin,
    archProvenanceNote: describeArchOrigin(archOrigin),
  };

  return {
    panorama,
    crossSections,
    controlPointsMm: cloneArchPoints(controlPointsMm),
    metrics,
  };
}

/**
 * Encode the curved panoramic MPR as a compressed 3D NIfTI-1 (.nii.gz) volume
 * with physical arch-length (X), superior-inferior (Y), and slab-thickness (Z) spacing.
 */
export async function encodePanoramaNiftiGz(reconstruction) {
  const { panorama, metrics } = reconstruction;
  const { width, height, stepMm, zMinMm, data } = panorama;
  // Flip rows so NIfTI j=0 is inferior (zMinMm) and j=height-1 is superior (zMaxMm).
  const oriented = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const srcRow = (height - 1 - row) * width;
    const dstRow = row * width;
    for (let col = 0; col < width; col++) {
      oriented[dstRow + col] = data[srcRow + col];
    }
  }
  const slabZ = Math.max(0.5, Number(metrics.slabThicknessMm) || 1);
  const affine = [
    stepMm, 0, 0, 0,
    0, stepMm, 0, zMinMm,
    0, 0, slabZ, 0,
    0, 0, 0, 1,
  ];
  return encodeNiftiGz({
    dims: [width, height, 1],
    affine,
    data: oriented,
    datatype: "FLOAT32",
    descrip: `CBCT Panorama ${metrics.slabMode} ${metrics.slabThicknessMm}mm`,
    sformCode: 0,
  });
}

/**
 * Build arch geometry and per-cross-section metrics CSV text.
 */
export function buildPanoramaMetricsCsv(reconstruction, { inputName = "" } = {}) {
  const { crossSections, metrics } = reconstruction;
  const headers = [
    "input_name",
    "section_number",
    "arc_mm",
    "center_x_mm",
    "center_y_mm",
    "center_z_mm",
    "buccal_normal_x",
    "buccal_normal_y",
    "buccal_lingual_extent_mm",
    "superior_inferior_extent_mm",
    "min_hu",
    "mean_hu",
    "max_hu",
    "bone_fraction",
    "total_arch_length_mm",
    "cross_section_count",
    "slab_thickness_mm",
    "slab_mode",
    "volume_spacing_mm",
    "affine_source",
    "arch_origin",
  ];
  const spacingStr = metrics.volumeSpacingMm.map((v) => v.toFixed(3)).join("x");
  const rows = crossSections.map((sec) => [
    inputName,
    sec.index + 1,
    sec.arcMm.toFixed(2),
    sec.centerMm[0].toFixed(2),
    sec.centerMm[1].toFixed(2),
    sec.centerMm[2].toFixed(2),
    sec.normal[0].toFixed(4),
    sec.normal[1].toFixed(4),
    sec.widthMm.toFixed(1),
    sec.heightMm.toFixed(1),
    sec.stats.minHu.toFixed(1),
    sec.stats.meanHu.toFixed(1),
    sec.stats.maxHu.toFixed(1),
    sec.stats.boneFraction.toFixed(4),
    metrics.totalArchLengthMm.toFixed(2),
    metrics.crossSectionCount,
    metrics.slabThicknessMm.toFixed(1),
    metrics.slabMode,
    spacingStr,
    metrics.affineSource,
    metrics.archOrigin,
  ]);
  return buildCsv(headers, rows);
}

/**
 * Build structured JSON provenance and arch geometry report.
 */
export function buildPanoramaProvenanceJson(
  reconstruction,
  {
    inputName = "",
    inputSha256 = "",
    isReferencePhantom = false,
    activeIndex = null,
    warnings = [],
  } = {},
) {
  const { metrics, controlPointsMm, crossSections } = reconstruction;
  const resolvedActive =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSection = crossSections[resolvedActive] ?? crossSections[0];

  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: metrics.panoramaDims[0],
    imageHeight: metrics.panoramaDims[1],
    calibration: {
      kind: metrics.affineSource,
      spacingMm: metrics.volumeSpacingMm,
      resampleStepMm: metrics.resampleStepMm,
    },
    notation: "patient-mm",
    parameters: {
      slabThicknessMm: metrics.slabThicknessMm,
      slabMode: metrics.slabMode,
      crossSectionSpacingMm: metrics.effectiveCrossSectionSpacingMm,
      crossSectionWidthMm: metrics.crossSectionWidthMm,
      crossSectionHeightMm: metrics.crossSectionHeightMm,
    },
    landmarks: {
      archControlPointsMm: controlPointsMm,
    },
    results: {
      totalArchLengthMm: metrics.totalArchLengthMm,
      crossSectionCount: metrics.crossSectionCount,
      activeCrossSectionIndex: resolvedActive,
      activeArcMm: activeSection ? activeSection.arcMm : 0,
      crossSectionWidthMm: metrics.crossSectionWidthMm,
      crossSectionHeightMm: metrics.crossSectionHeightMm,
      panoramaDims: metrics.panoramaDims,
      panoramaZRangeMm: metrics.panoramaZRangeMm,
      volumeDims: metrics.volumeDims,
      volumeSpacingMm: metrics.volumeSpacingMm,
      affineSource: metrics.affineSource,
      archOrigin: metrics.archOrigin,
      archProvenanceNote: metrics.archProvenanceNote,
      isReferencePhantom: Boolean(isReferencePhantom),
      inputSha256,
      crossSections: crossSections.map((sec) => ({
        index: sec.index,
        arcMm: sec.arcMm,
        centerMm: sec.centerMm,
        tangent: sec.tangent,
        normal: sec.normal,
        widthMm: sec.widthMm,
        heightMm: sec.heightMm,
        stats: sec.stats,
      })),
    },
    warnings,
  });

  return {
    ...base,
    disclaimer: DENTAL_DISCLAIMER,
  };
}

/**
 * Pure RGBA panoramic PNG encoder (works in both Node and browser).
 * Draws a subtle vertical indicator for the active cross-section column.
 */
export function renderPanoramaPngBytes(
  reconstruction,
  { windowWidth = 2500, windowLevel = 500, activeIndex = null } = {},
) {
  const { panorama, crossSections, metrics } = reconstruction;
  const wl = computePanoramaDisplayWindow({
    windowWidth,
    windowLevel,
    slabMode: metrics.slabMode,
    slabThicknessMm: metrics.slabThicknessMm,
    stepMm: panorama.stepMm,
  });
  const rgba = sliceToRgba(panorama.data, panorama.width, panorama.height, {
    windowWidth: wl.windowWidth,
    windowCenter: wl.windowCenter,
  });

  const idx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSec = crossSections[idx];
  if (activeSec && panorama.totalLengthMm > 0) {
    const col = Math.max(
      0,
      Math.min(
        panorama.width - 1,
        Math.round((activeSec.arcMm / panorama.totalLengthMm) * (panorama.width - 1)),
      ),
    );
    for (let row = 0; row < panorama.height; row += 2) {
      const o = (row * panorama.width + col) * 4;
      rgba[o] = 34;
      rgba[o + 1] = 197;
      rgba[o + 2] = 94;
      rgba[o + 3] = 255;
    }
  }

  return encodeRgbaToPng(rgba, panorama.width, panorama.height);
}

/**
 * Pure RGBA cross-section montage PNG encoder (works in both Node and browser).
 * Tiles cross-sections into a compact grid with borders and active highlight.
 */
export function renderCrossSectionMontagePngBytes(
  reconstruction,
  { windowWidth = 2500, windowLevel = 500, activeIndex = null, maxTiles = 24 } = {},
) {
  const { crossSections, metrics } = reconstruction;
  const total = crossSections.length;
  if (total === 0) {
    return encodeRgbaToPng(new Uint8ClampedArray(4), 1, 1);
  }
  const activeIdx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < total
      ? activeIndex
      : metrics.activeCrossSectionIndex;

  const selected = [];
  if (total <= maxTiles) {
    for (let i = 0; i < total; i++) selected.push(crossSections[i]);
  } else {
    for (let k = 0; k < maxTiles; k++) {
      const idx = Math.round((k / (maxTiles - 1)) * (total - 1));
      selected.push(crossSections[idx]);
    }
  }

  const tileW = selected[0].widthPx;
  const tileH = selected[0].heightPx;
  const cols = Math.min(selected.length, Math.max(2, Math.ceil(Math.sqrt(selected.length))));
  const rows = Math.ceil(selected.length / cols);
  const pad = 6;
  const outW = cols * tileW + (cols + 1) * pad;
  const outH = rows * tileH + (rows + 1) * pad;
  const out = new Uint8ClampedArray(outW * outH * 4);

  // Dark neutral background
  for (let i = 0; i < outW * outH; i++) {
    const o = i * 4;
    out[o] = 18;
    out[o + 1] = 22;
    out[o + 2] = 28;
    out[o + 3] = 255;
  }

  for (let t = 0; t < selected.length; t++) {
    const sec = selected[t];
    const c = t % cols;
    const r = Math.floor(t / cols);
    const ox = pad + c * (tileW + pad);
    const oy = pad + r * (tileH + pad);
    const tileRgba = sliceToRgba(sec.data, sec.widthPx, sec.heightPx, {
      windowWidth,
      windowCenter: windowLevel,
    });
    for (let y = 0; y < sec.heightPx; y++) {
      const srcOff = y * sec.widthPx * 4;
      const dstOff = ((oy + y) * outW + ox) * 4;
      out.set(tileRgba.subarray(srcOff, srcOff + sec.widthPx * 4), dstOff);
    }
    const isActive = sec.index === activeIdx;
    const border = isActive ? [34, 197, 94] : [71, 85, 105];
    for (let x = ox - 1; x <= ox + tileW; x++) {
      for (const y of [oy - 1, oy + tileH]) {
        if (x >= 0 && x < outW && y >= 0 && y < outH) {
          const o = (y * outW + x) * 4;
          out[o] = border[0];
          out[o + 1] = border[1];
          out[o + 2] = border[2];
          out[o + 3] = 255;
        }
      }
    }
    for (let y = oy - 1; y <= oy + tileH; y++) {
      for (const x of [ox - 1, ox + tileW]) {
        if (x >= 0 && x < outW && y >= 0 && y < outH) {
          const o = (y * outW + x) * 4;
          out[o] = border[0];
          out[o + 1] = border[1];
          out[o + 2] = border[2];
          out[o + 3] = 255;
        }
      }
    }
  }

  return encodeRgbaToPng(out, outW, outH);
}
