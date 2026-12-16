import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow, pinnedDentalGzip } from "../../../test-utils/dental-offline.mjs";
import examples from "../../../test/example-fixtures/ceph-3d.json" with { type: "json" };
import { generateCeph3dPhantom } from "@neurodesk/dental-core";

export async function syntheticCeph3dFile() {
  const phantom = await generateCeph3dPhantom();
  return {
    name: phantom.filename,
    mimeType: "application/gzip",
    buffer: pinnedDentalGzip(phantom.niftiGzBytes, examples[0].files[0]),
  };
}

export async function uploadFixture(page) {
  await uploadFiles(page, [["#cbctInput", await syntheticCeph3dFile()]]);
}

export const verifyOffline = dentalReportWorkflow("ceph-3d", uploadFixture, "Ceph 3D ready · ANB 0.6°");
