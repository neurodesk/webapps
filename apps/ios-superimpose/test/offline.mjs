import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateWearPairPhantom } from "@neurodesk/dental-core";

export function syntheticWearPairFiles() {
  const pair = generateWearPairPhantom();
  return {
    t1: { name: pair.t1Filename, mimeType: "model/stl", buffer: Buffer.from(pair.t1StlBytes) },
    t2: { name: pair.t2Filename, mimeType: "model/stl", buffer: Buffer.from(pair.t2StlBytes) },
  };
}

export const verifyOffline = dentalReportWorkflow("ios-superimpose", "serial-growth", "Wear withheld (check alignment)");
