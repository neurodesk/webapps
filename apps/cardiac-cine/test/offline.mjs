import { exampleWorkflow } from "../../../test-utils/analysis-workflows.mjs";

export async function verifyOffline(page, download) {
  await exampleWorkflow(page, "cardiac-cine", download);
}
