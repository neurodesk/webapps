import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateDentalArchPairPhantom } from "@neurodesk/dental-core";

export function syntheticArchPairFiles() {
  const phantom = generateDentalArchPairPhantom();
  return {
    upper: {
      name: phantom.upperFilename,
      mimeType: "model/stl",
      buffer: Buffer.from(phantom.upperStlBytes),
    },
    lower: {
      name: phantom.lowerFilename,
      mimeType: "model/stl",
      buffer: Buffer.from(phantom.lowerStlBytes),
    },
  };
}

export const verifyOffline = dentalReportWorkflow("arch-analysis", "synthetic-dental-arch-pair", "Bolton Ant 77.2%");
