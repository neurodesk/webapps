import { exampleWorkflow } from "../../../test-utils/analysis-workflows.mjs";

export async function verifyOffline(page, { download }) {
  return exampleWorkflow(page, "b1-b0-mapping", download);
}
