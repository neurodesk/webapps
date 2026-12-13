import { volume, checkLabels, imageResult } from "@neurodesk/analysis-workspace/volume";
import { regionsOf } from "@neurodesk/analysis-workspace/regions";
import { engine, itkImage, resampled } from "@neurodesk/analysis-workspace/registration";
import { table } from "@neurodesk/analysis-workspace/tables";

export async function analyze({ image, template, labels }) {
  const grid = await volume(image[0]);
  const atlas = await volume(template[0]);
  const mask = await volume(labels[0], atlas);
  if (!checkLabels(mask.data).length) throw new Error("The atlas is empty.");
  const ants = await engine();
  let registration;
  try {
    registration = ants.register({ fixed: itkImage(grid), moving: itkImage(atlas) });
    const warped = ants.apply({ registration, moving: itkImage(mask), interpolation: "nearest" });
    const data = await resampled(warped, grid);
    const registered = await resampled(registration.warped, grid);
    const regions = regionsOf(grid, { data });
    const transform = (title, name, extension) => ({
      title,
      bytes: registration.transforms[name].slice(),
      extension,
    });
    return {
      tables: {
        metrics: table(
          "Subject-space regions",
          ["label", "voxels", "volume_mm3", "mean_signal", "sd"],
          regions.map((r) => [r.id, r.n, r.mm3, r.mean, r.sd])
        ),
      },
      images: {
        aligned: imageResult("Transferred atlas", grid, new Uint16Array(data), true),
        registered: imageResult("Registered template", grid, registered),
      },
      files: {
        affine: transform("ANTs affine", "0GenericAffine.mat", "mat"),
        warp: transform("Forward warp", "1Warp.nii.gz", "nii.gz"),
        inverse: transform("Inverse warp", "1InverseWarp.nii.gz", "nii.gz"),
      },
      details: { method: "ANTs SyN", seed: registration.seed },
      plot: {
        title: "Volume (mm³) by label",
        labels: regions.map((r) => r.id),
        values: regions.map((r) => r.mm3),
      },
      note: "Review the registration before using subject-space volumes.",
    };
  } finally {
    if (registration) ants.release(registration);
    ants.terminate();
  }
}
