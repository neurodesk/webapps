import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateDentalArchPairPhantom } from "@neurodesk/dental-core";

export function syntheticOcclusionPairFiles() {
  const phantom = generateDentalArchPairPhantom();
  return {
    upper: { name: phantom.upperFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.upperStlBytes) },
    lower: { name: phantom.lowerFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.lowerStlBytes) },
  };
}

export const verifyOffline = dentalReportWorkflow("occlusion-map", "synthetic-articulated-arches", "Occlusion map ready");
