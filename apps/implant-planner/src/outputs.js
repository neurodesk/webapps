// Output artifact serializers for Implant Site Planner:
// virtual-implant.stl, implant-plan.png, implant-plan.csv, and implant-plan.json.
// All artifacts are serialized strictly from a frozen evaluation snapshot.
import {
  buildDentalOutputs,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { APP } from "./config.js";

export function buildOutputFiles(plan, { inputName, inputSha256, settings, annotatedPngBytes }) {
  const csvText = buildMetricsCsv(plan.measures, { decimals: 3 });

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: plan.volumeMeta.dims[0],
    imageHeight: plan.volumeMeta.dims[1],
    calibration: {
      kind: "nifti-affine-mm",
      affineSource: plan.volumeMeta.affineSource,
      spacingMm: plan.volumeMeta.spacing,
      dims: plan.volumeMeta.dims,
      verticalAxis: "scanner-z",
      stlCoordinateSpace: "scanner-ras-mm",
    },
    notation: "fdi",
    parameters: {
      toothFdi: settings.toothFdi,
      diameterMm: settings.diameterMm,
      lengthMm: settings.lengthMm,
      taperRatio: settings.taperRatio,
      buccolingualTiltDeg: settings.buccolingualTiltDeg,
      mesiodistalTiltDeg: settings.mesiodistalTiltDeg,
      subcrestalDepthMm: settings.subcrestalDepthMm,
      boneThreshold: settings.boneThreshold,
      hazardRadiusMm: settings.hazardRadiusMm,
    },
    landmarks: {
      crestMm: plan.pose.crestMm,
      platformMm: plan.pose.platformMm,
      apexMm: plan.pose.apexMm,
      hazardMm: plan.clearance?.hazardMm ?? null,
    },
    results: {
      inputSha256,
      coordinateFrameNote: plan.coordinateFrameNote,
      tooth: plan.tooth,
      summary: plan.summary,
      frame: plan.frame,
      pose: {
        crestMm: plan.pose.crestMm,
        platformMm: plan.pose.platformMm,
        apexMm: plan.pose.apexMm,
        implantAxis: plan.pose.implantAxis,
        diameterMm: plan.pose.diameterMm,
        lengthMm: plan.pose.lengthMm,
        taperRatio: plan.pose.taperRatio,
        subcrestalDepthMm: plan.pose.subcrestalDepthMm,
        buccolingualTiltDeg: plan.pose.buccolingualTiltDeg,
        mesiodistalTiltDeg: plan.pose.mesiodistalTiltDeg,
      },
      ridge: {
        width1Mm: plan.ridge.width1Mm,
        width3Mm: plan.ridge.width3Mm,
        width5Mm: plan.ridge.width5Mm,
        ridgeHeightMm: plan.ridge.ridgeHeightMm,
        heightToHazardMm: plan.ridge.heightToHazardMm,
        requiredDepthMm: plan.ridge.requiredDepthMm,
        heightInsufficient: plan.ridge.heightInsufficient,
        stoppedAtInteriorLumen: plan.ridge.stoppedAtInteriorLumen,
      },
      walls: {
        minBuccalWallMm: plan.walls.minBuccalWallMm,
        minLingualWallMm: plan.walls.minLingualWallMm,
        minBuccalDepthMm: plan.walls.minBuccalDepthMm,
        minLingualDepthMm: plan.walls.minLingualDepthMm,
        buccalStatus: plan.walls.buccalStatus,
        lingualStatus: plan.walls.lingualStatus,
        buccalWarning: plan.walls.buccalWarning,
        lingualWarning: plan.walls.lingualWarning,
      },
      clearance: plan.clearance,
      greyValues: plan.greyValues,
      stl: {
        filename: "virtual-implant.stl",
        coordinateSpace: "scanner-ras-mm",
        triangleCount: plan.stl.triangleCount,
        byteLength: plan.stl.stlBytes.byteLength,
      },
      measures: plan.measures,
    },
    warnings: plan.warnings,
  });

  const { files } = buildDentalOutputs([
    {
      role: "stl",
      description: "Virtual implant mesh (STL)",
      filename: "virtual-implant.stl",
      kind: "stl",
      content: plan.stl.stlBytes,
    },
    {
      role: "annotated",
      description: "Annotated axial & cross-section (PNG)",
      filename: "implant-plan.png",
      kind: "png",
      content: annotatedPngBytes,
    },
    {
      role: "metrics",
      description: "Planning geometry & clearance (CSV)",
      filename: "implant-plan.csv",
      kind: "csv",
      content: csvText,
    },
    {
      role: "plan",
      description: "Implant plan & provenance (JSON)",
      filename: "implant-plan.json",
      kind: "json",
      content: record,
    },
  ]);

  return { record, csvText, files };
}
