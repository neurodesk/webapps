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

export async function analyze({ image, template, labels }, parameters = {}, { createEngine = engine } = {}) {
  const grid = await volume(image[0]);
  const atlas = await volume(template[0]);
  const mask = await volume(labels[0], atlas);
  const maskIds = checkLabels(mask.data);
  if (!maskIds.length) throw new Error("The atlas is empty.");
  const ants = await createEngine();
  let registration;
  try {
    registration = ants.register({ fixed: itkImage(grid), moving: itkImage(atlas) });
    const warped = ants.apply({ registration, moving: itkImage(mask), interpolation: "nearest" });
    const data = await resampled(warped, grid);
    const registered = await resampled(registration.warped, grid);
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

    const details = { method: "ANTs SyN", seed: registration.seed };
    if (hasAllenLabels) details.labelOntology = "Allen Mouse Brain CCFv3";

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
      note: "Review the Transferred atlas overlay and Registered template before using subject-space volumes.",
    };
  } finally {
    if (registration) ants.release(registration);
    ants.terminate();
  }
}
