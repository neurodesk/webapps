import { generateCeph3dPhantom } from "@neurodesk/dental-core";

export async function syntheticCeph3dFile() {
  const phantom = await generateCeph3dPhantom();
  return {
    name: phantom.filename,
    mimeType: "application/gzip",
    buffer: Buffer.from(phantom.niftiGzBytes),
  };
}
