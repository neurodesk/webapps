// Frozen-snapshot output artifact builders for Airway & Sinus Volumetry:
// binary NIfTI mask, watertight STL mesh, annotated multiplanar+profile PNG,
// slice-by-slice area profile CSV, and summary provenance JSON.
import {
  buildCsv,
  buildDentalOutputs,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { APP } from "./config.js";

export function buildProfileCsv(analysis) {
  const isSinus = analysis.mode === "sinus";
  const floorZ = analysis.metrics.sinus?.floorZMm ?? null;
  const topZ = analysis.metrics.sinus?.graftTopZMm ?? null;
  const liftMm = analysis.metrics.sinus?.graftLiftMm ?? 0;
  const sliceDz = analysis.metrics.sinus?.sliceThicknessMm ?? analysis.volume?.spacingMm?.[2] ?? 1;
  const mcaSlice = analysis.metrics.mca?.sliceIndex ?? -1;

  const headers = [
    "slice_index",
    "z_mm",
    "voxel_count",
    "area_mm2",
    "ap_diameter_mm",
    "lateral_diameter_mm",
    "is_axial_mca",
    "in_virtual_graft_zone",
  ];

  const rows = analysis.profile.map((row) => {
    const inGraft =
      isSinus &&
      liftMm > 0 &&
      floorZ !== null &&
      topZ !== null &&
      Math.min(row.zMm + 0.5 * sliceDz, topZ) - Math.max(row.zMm - 0.5 * sliceDz, floorZ) > 1e-6;
    return [
      row.sliceIndex,
      row.zMm,
      row.voxelCount,
      row.areaMm2,
      row.apMm,
      row.lateralMm,
      row.sliceIndex === mcaSlice ? "true" : "false",
      inGraft ? "true" : "false",
    ];
  });

  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  {
    inputName,
    maskNiftiGz,
    stlBytes,
    annotatedPngBytes,
  },
) {
  const csvText = buildProfileCsv(analysis);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: analysis.volume.dims[0],
    imageHeight: analysis.volume.dims[1],
    calibration: {
      kind: analysis.volume.affineSource || "nifti-affine",
      spacingMm: analysis.volume.spacingMm,
      voxelVolumeMm3: analysis.volume.voxelVolumeMm3,
    },
    notation: "patient-mm",
    parameters: analysis.parameters,
    landmarks: {
      seedMm: analysis.parameters.seedMm,
      seedVoxel: analysis.parameters.seedVoxel,
    },
    results: {
      mode: analysis.mode,
      coordinateSystem: "RAS mm",
      intensityScaleNote:
        "CBCT grey values are relative scanner intensities, not calibrated Hounsfield Units.",
      graftModel:
        analysis.mode === "sinus"
          ? "Full-sinus-width planar horizontal sinus-floor elevation lift (Uchida et al., 1998)"
          : null,
      volume: analysis.volume,
      leakGuard: analysis.leakGuard,
      metrics: analysis.metrics,
      mesh: analysis.mesh,
      sliceCount: analysis.profile.length,
    },
    warnings: analysis.warnings,
  });

  const { files } = buildDentalOutputs([
    { role: "mask", description: "Binary segmentation mask (NIfTI .nii.gz)", filename: "airway-sinus-mask.nii.gz", kind: "nifti", content: maskNiftiGz },
    { role: "mesh", description: "Watertight 3D surface mesh (STL, RAS mm)", filename: "airway-sinus.stl", kind: "stl", content: stlBytes },
    { role: "annotated", description: "Annotated MPR + area profile (PNG)", filename: "airway-sinus.png", kind: "png", content: annotatedPngBytes },
    { role: "profile", description: "Slice-by-slice area profile (CSV)", filename: "airway-sinus-profile.csv", kind: "csv", content: csvText },
    { role: "summary", description: "Volumetry summary & provenance (JSON)", filename: "airway-sinus.json", kind: "json", content: record },
  ]);

  return { record, csvText, files };
}
