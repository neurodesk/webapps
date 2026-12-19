import { exampleWorkflow } from "../../../test-utils/analysis-workflows.mjs";

export async function verifyOffline(page, download) {
  await exampleWorkflow(page, "pc-flow", download);
}
