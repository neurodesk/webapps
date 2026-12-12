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
