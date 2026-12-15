// Frozen-snapshot export serializers for Mandibular Canal Tracer:
// watertight binary STL, 3D binary NIfTI mask (.nii.gz), annotated multiplanar PNG,
// centerline & diameter profile CSV, and provenance/metrics JSON.
import { buildCsv } from "@neurodesk/dental-core/report";
import { APP } from "./config.js";

export const EXPORT_FILENAMES = Object.freeze({
  stl: "mandibular-canal.stl",
  mask: "mandibular-canal-mask.nii.gz",
  annotated: "mandibular-canal.png",
  profile: "mandibular-canal.csv",
  provenance: "mandibular-canal.json",
});

export function buildProfileCsv(analysis) {
  const headers = [
    "station",
    "side",
    "arc_mm",
    "x_mm",
    "y_mm",
    "z_mm",
    "diameter_mm",
    "radius_mm",
    "lumen_grey_value",
    "wall_rays",
    "quality",
  ];
  const rows = analysis.profile.map((st) => [
    st.index,
    analysis.side,
    st.arcMm.toFixed(3),
    st.pointMm[0].toFixed(3),
    st.pointMm[1].toFixed(3),
    st.pointMm[2].toFixed(3),
    st.diameterMm !== null ? st.diameterMm.toFixed(3) : "",
    st.radiusMm !== null ? st.radiusMm.toFixed(3) : "",
    st.lumenGreyValue,
    st.wallRays,
    st.quality,
  ]);
  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  { inputName, volumeMeta, settings, annotatedPngBytes },
) {
  const csvText = buildProfileCsv(analysis);

  const record = {
    schema: "neurodesk-canal-tracer-v1",
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    coordinateSystem: "scanner-RAS-mm",
    stlCoordinateNote:
      "Binary STL vertex coordinates are in scanner RAS millimetres; LPS-based dental CAD software may require X and Y axis inversion.",
    intensityScale: "relative-cbct-grey-value",
    intensityNote:
      "CBCT grey values are relative voxel intensities, not calibrated Hounsfield Units (HU).",
    input: {
      name: inputName || "",
      dims: volumeMeta.dims,
      spacingMm: volumeMeta.spacing,
      affineSource: volumeMeta.affineSource,
      datatype: volumeMeta.datatype,
      verifiedSyntheticPhantom: Boolean(volumeMeta.isVerifiedPhantom),
    },
    parameters: {
      side: settings.side,
      targetGreyValue: settings.targetIntensity,
      stepMm: analysis.stepMm,
    },
    seeds: analysis.seeds,
    summary: analysis.summary,
    profile: analysis.profile,
    warnings: analysis.warnings,
  };

  const stlFile = new File([analysis.stlBytes], EXPORT_FILENAMES.stl, {
    type: "model/stl",
  });
  const maskFile = new File([analysis.maskNiftiGzBytes], EXPORT_FILENAMES.mask, {
    type: "application/gzip",
  });
  const annotatedFile = new File(
    [annotatedPngBytes ?? new Uint8Array()],
    EXPORT_FILENAMES.annotated,
    { type: "image/png" },
  );
  const profileFile = new File([csvText], EXPORT_FILENAMES.profile, {
    type: "text/csv;charset=utf-8",
  });
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    EXPORT_FILENAMES.provenance,
    { type: "application/json" },
  );

  return {
    record,
    csvText,
    files: {
      stl: {
        description: "Mandibular canal mesh (STL, RAS mm)",
        file: stlFile,
      },
      mask: {
        description: "3D canal label mask (NIfTI)",
        file: maskFile,
      },
      annotated: {
        description: "Annotated multiplanar view (PNG)",
        file: annotatedFile,
      },
      profile: {
        description: "Centerline & diameter profile (CSV)",
        file: profileFile,
      },
      provenance: {
        description: "Canal morphometry report (JSON)",
        file: reportFile,
      },
    },
  };
}
