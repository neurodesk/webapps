import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateCrownPrepPhantom } from "@neurodesk/dental-core";

export function syntheticPrepFiles() {
  const phantom = generateCrownPrepPhantom();
  return {
    prep: { name: phantom.prepFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.prepStlBytes) },
    opposing: { name: phantom.opposingFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.opposingStlBytes) },
  };
}

export const verifyOffline = dentalReportWorkflow("prep-checker", "synthetic-crown-prep", "Prep check ready");
