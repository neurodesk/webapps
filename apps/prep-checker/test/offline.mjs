import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import assert from "node:assert/strict";
import { dentalReportWorkflow } from "../../../test-utils/dental-offline.mjs";
import { generateCrownPrepPhantom } from "@neurodesk/dental-core";

export function syntheticPrepFiles() {
  const phantom = generateCrownPrepPhantom();
  return {
    prep: { name: phantom.prepFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.prepStlBytes) },
    opposing: { name: phantom.opposingFilename, mimeType: "model/stl", buffer: Buffer.from(phantom.opposingStlBytes) },
  };
}

export async function uploadFixture(page) {
  const { prep, opposing } = syntheticPrepFiles();
  await uploadFiles(page, [
    ["#prepInput", prep, "#prepFileInfo"],
    ["#oppInput", opposing, "#oppFileInfo"],
  ]);
}

export const verifyOffline = dentalReportWorkflow("prep-checker", uploadFixture, "TOC 13.4°", report => {
  assert.equal(report.results.clearance.evaluated, true, "The opposing arch must be included");
});
