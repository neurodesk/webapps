import { volume, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
import { regionsOf } from "@neurodesk/analysis-workspace/regions";
import { engine, itkImage, resampled } from "@neurodesk/analysis-workspace/registration";
import { table } from "@neurodesk/analysis-workspace/tables";
import { describeAtlasRegions } from "./allen-ccf.js";

function robustWindow(values) {
  let min = Infinity;
  let max = -Infinity;
  const stride = Math.max(1, Math.floor(values.length / 65536));
  const sample = [];
  for (let i = 0; i < values.length; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sample.push(v);
  }
  if (!sample.length) return { min: 0, max: 1 };
  if (max <= min) return { min, max: min + 1 };
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor(sample.length * 0.01)];
  const hi = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))];
  return hi > lo ? { min: lo, max: hi } : { min, max };
}

/**
 * Convert a scalar MRI volume into a fresh 8-bit grayscale underlay for
 * `analysis-workspace`'s `showSlices(..., { background, overlayAlpha })`.
 */
export function toGrayscaleBackground(values) {
  const { min, max } = robustWindow(values);
  const span = max - min || 1;
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const norm = Number.isFinite(v) ? (v - min) / span : 0;
    out[i] = Math.max(0, Math.min(255, Math.round(norm * 255)));
  }
  return out;
}

const MAX_EXTENT_SCALE_RATIO = 3.0;
const MIN_ALIGNMENT_DICE = 0.5;
const MIN_ALIGNMENT_CORR = 0.25;

function voxelSpacingMm(vol) {
  const a = vol.affine;
  if (Array.isArray(a) && a.length >= 3) {
    return [0, 1, 2].map((j) => Math.hypot(Number(a[0]?.[j] ?? 0), Number(a[1]?.[j] ?? 0), Number(a[2]?.[j] ?? 0)) || 1);
  }
  if (Array.isArray(vol.spacing) && vol.spacing.length >= 3) {
    return vol.spacing.slice(0, 3).map((s) => Math.abs(Number(s)) || 1);
  }
  return [1, 1, 1];
}

function voxelVolumeMm3(vol) {
  const a = vol.affine;
  if (Array.isArray(a) && a.length >= 3) {
    const det =
      a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
      - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
      + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if (Number.isFinite(det) && Math.abs(det) > 0) return Math.abs(det);
  }
  const s = voxelSpacingMm(vol);
  return s[0] * s[1] * s[2];
}

function foregroundThreshold(values) {
  let rawMin = Infinity;
  let rawMax = -Infinity;
  const stride = Math.max(1, Math.floor(values.length / 65536));
  for (let i = 0; i < values.length; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  }
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 0;
  if (rawMax - rawMin <= 1e-6) return 0;
  const { min, max } = robustWindow(values);
  const base = Math.max(0, min);
  return base + 0.05 * Math.max(0, max - base);
}

/** Measure physical grid & foreground bounding-box extent (mm) for pre-registration scale verification. */
export function measurePhysicalExtentMm(vol) {
  const [nx, ny, nz] = vol.dims;
  const spacing = voxelSpacingMm(vol);
  const gridDimsMm = [nx * spacing[0], ny * spacing[1], nz * spacing[2]];
  const gridDiagMm = Math.hypot(gridDimsMm[0], gridDimsMm[1], gridDimsMm[2]);
  const thresh = foregroundThreshold(vol.data);

  let minX = nx;
  let maxX = -1;
  let minY = ny;
  let maxY = -1;
  let minZ = nz;
  let maxZ = -1;
  let fgCount = 0;

  for (let z = 0; z < nz; z++) {
    const zOff = z * nx * ny;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const v = vol.data[yOff + x];
        if (Number.isFinite(v) && v > thresh) {
          fgCount++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
      }
    }
  }

  const dimsMm = fgCount > 0
    ? [(maxX - minX + 1) * spacing[0], (maxY - minY + 1) * spacing[1], (maxZ - minZ + 1) * spacing[2]]
    : gridDimsMm;
  const diagMm = Math.hypot(dimsMm[0], dimsMm[1], dimsMm[2]);
  return {
    spacing,
    gridDiagMm,
    diagMm: diagMm > 0 ? diagMm : gridDiagMm,
    dimsMm,
    foregroundVoxels: fgCount,
    foregroundThreshold: thresh,
    voxelVolMm3: voxelVolumeMm3(vol),
  };
}

function computeAlignmentQuality(grid, registered, transferredLabels, sourceMask, atlas, subjExtent) {
  const n = grid.data.length;
  const subjThresh = subjExtent.foregroundThreshold;
  const regThresh = foregroundThreshold(registered);

  let subjFg = 0;
  let labelFg = 0;
  let interFg = 0;
  let corrN = 0;
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;

  for (let i = 0; i < n; i++) {
    const sv = grid.data[i];
    const rv = registered[i];
    const sPos = Number.isFinite(sv) && sv > subjThresh;
    const lPos = transferredLabels[i] > 0;
    const rPos = Number.isFinite(rv) && rv > regThresh;
    if (sPos) subjFg++;
    if (lPos) labelFg++;
    if (sPos && lPos) interFg++;
    if ((sPos || rPos) && Number.isFinite(sv) && Number.isFinite(rv)) {
      corrN++;
      sumA += sv;
      sumB += rv;
      sumAA += sv * sv;
      sumBB += rv * rv;
      sumAB += sv * rv;
    }
  }

  const foregroundDice = subjFg + labelFg > 0 ? (2 * interFg) / (subjFg + labelFg) : 0;
  let templateCorrelation = null;
  if (corrN >= 16) {
    const varA = sumAA - (sumA * sumA) / corrN;
    const varB = sumBB - (sumB * sumB) / corrN;
    if (varA > 1e-12 && varB > 1e-12) {
      templateCorrelation = (sumAB - (sumA * sumB) / corrN) / Math.sqrt(varA * varB);
    }
  }

  let sourceLabelVoxels = 0;
  for (let i = 0; i < sourceMask.data.length; i++) {
    if (sourceMask.data[i] > 0) sourceLabelVoxels++;
  }
  const sourceAtlasVolumeMm3 = sourceLabelVoxels * voxelVolumeMm3(atlas);
  const transferredAtlasVolumeMm3 = labelFg * subjExtent.voxelVolMm3;
  const volumeRatio = sourceAtlasVolumeMm3 > 0 ? transferredAtlasVolumeMm3 / sourceAtlasVolumeMm3 : null;

  return {
    foregroundDice: Number(foregroundDice.toFixed(4)),
    templateCorrelation: templateCorrelation !== null ? Number(templateCorrelation.toFixed(4)) : null,
    sourceAtlasVolumeMm3: Number(sourceAtlasVolumeMm3.toFixed(3)),
    transferredAtlasVolumeMm3: Number(transferredAtlasVolumeMm3.toFixed(3)),
    volumeRatio: volumeRatio !== null ? Number(volumeRatio.toFixed(4)) : null,
  };
}

export async function analyze({ image, template, labels }, parameters = {}, { createEngine = engine } = {}) {
  const grid = await volume(image[0]);
  const atlas = await volume(template[0]);
  const mask = await volume(labels[0], atlas);
  const maskIds = checkLabels(mask.data);
  if (!maskIds.length) throw new Error("The atlas is empty.");

  const subjExtent = measurePhysicalExtentMm(grid);
  const atlasExtent = measurePhysicalExtentMm(atlas);
  const extentRatio = Math.max(
    subjExtent.diagMm / Math.max(1e-6, atlasExtent.diagMm),
    atlasExtent.diagMm / Math.max(1e-6, subjExtent.diagMm),
  );
  if (extentRatio > MAX_EXTENT_SCALE_RATIO) {
    throw new Error(
      `Physical size mismatch: subject image extent (${subjExtent.diagMm.toFixed(1)} mm) differs from atlas template (${atlasExtent.diagMm.toFixed(1)} mm) by ${extentRatio.toFixed(1)}× (limit ${MAX_EXTENT_SCALE_RATIO}×). Check whether one volume uses ×10 rodent voxel scaling or incorrect spatial units.`
    );
  }

  const ants = await createEngine();
  let registration;
  try {
    registration = ants.register({ fixed: itkImage(grid), moving: itkImage(atlas) });
    const warped = ants.apply({ registration, moving: itkImage(mask), interpolation: "nearest" });
    const data = await resampled(warped, grid);
    const registered = await resampled(registration.warped, grid);
    const quality = computeAlignmentQuality(grid, registered, data, mask, atlas, subjExtent);
    const warnings = [];
    if (grid.data.length >= 64) {
      if (
        quality.foregroundDice < MIN_ALIGNMENT_DICE
        || (quality.templateCorrelation !== null && quality.templateCorrelation < MIN_ALIGNMENT_CORR)
      ) {
        const corrText = quality.templateCorrelation !== null ? quality.templateCorrelation.toFixed(2) : "n/a";
        warnings.push(
          `Warning: poor registration alignment (foreground Dice ${quality.foregroundDice.toFixed(2)}, template correlation ${corrText}); verify voxel scaling and inspect the overlays before trusting region volumes.`
        );
      }
      if (quality.volumeRatio !== null && (quality.volumeRatio > 1.6 || quality.volumeRatio < 0.6)) {
        warnings.push(
          `Warning: transferred atlas volume (${quality.transferredAtlasVolumeMm3.toFixed(1)} mm³) is ${quality.volumeRatio.toFixed(2)}× the template atlas volume (${quality.sourceAtlasVolumeMm3.toFixed(1)} mm³); verify voxel-size scaling in both NIfTI headers.`
        );
      }
    }
    const { regions, hasAllenLabels } = describeAtlasRegions(regionsOf(grid, { data }), {
      labelFileName: labels[0]?.name ?? "",
      ontology: parameters?.labelOntology,
      sourceIds: maskIds,
    });
    const transform = (title, name, extension) => ({
      title,
      bytes: registration.transforms[name].slice(),
      extension,
    });

    const aligned = imageResult("Transferred atlas", grid, new Uint16Array(data), true);
    aligned.preview = {
      ...aligned.preview,
      background: toGrayscaleBackground(grid.data),
      overlayAlpha: 0.45,
      labelPrefix: "Transferred atlas on MRI",
    };

    const registeredImage = imageResult("Registered template", grid, registered);
    const regWin = robustWindow(registered);
    registeredImage.preview = {
      ...registeredImage.preview,
      displayMin: regWin.min,
      displayMax: regWin.max,
      labelPrefix: "Registered template",
    };

    const details = {
      method: "ANTs SyN",
      seed: registration.seed,
      alignment: quality,
      ...(warnings.length ? { warnings } : {}),
    };
    if (hasAllenLabels) details.labelOntology = "Allen Mouse Brain CCFv3";

    const noteParts = [
      `Foreground overlap Dice ${quality.foregroundDice.toFixed(2)}${quality.templateCorrelation !== null ? `, template correlation ${quality.templateCorrelation.toFixed(2)}` : ""}.`,
      ...warnings,
      "Review the Transferred atlas overlay and Registered template before using subject-space volumes.",
    ];

    return {
      tables: {
        metrics: table(
          "Subject-space regions",
          ["label", "acronym", "structure", "voxels", "volume_mm3", "mean_signal", "sd"],
          regions.map((r) => [r.id, r.acronym, r.name, r.n, r.mm3, r.mean, r.sd])
        ),
      },
      images: {
        aligned,
        registered: registeredImage,
      },
      files: {
        affine: transform("ANTs affine", "0GenericAffine.mat", "mat"),
        warp: transform("Forward warp", "1Warp.nii.gz", "nii.gz"),
        inverse: transform("Inverse warp", "1InverseWarp.nii.gz", "nii.gz"),
      },
      details,
      plot: {
        title: "Volume (mm³) by region",
        labels: regions.map((r) => r.chartLabel),
        values: regions.map((r) => r.mm3),
      },
      note: noteParts.join(" "),
    };
  } finally {
    if (registration) ants.release(registration);
    ants.terminate();
  }
}
