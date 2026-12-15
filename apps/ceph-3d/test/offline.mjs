import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateCeph3dPhantom } from "@neurodesk/dental-core";

export async function syntheticCeph3dFile() {
  const phantom = await generateCeph3dPhantom();
  return {
    name: phantom.filename,
    mimeType: "application/gzip",
    buffer: Buffer.from(phantom.niftiGzBytes),
  };
}

export const verifyOffline = dentalReportWorkflow("ceph-3d", "synthetic-ceph3d-cbct", "Ceph 3D ready · ANB 0.6°");
