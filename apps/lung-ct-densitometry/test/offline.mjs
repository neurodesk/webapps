import { exampleWorkflow } from "../../../test-utils/analysis-workflows.mjs";

export async function verifyOffline(page, { download }) {
  return exampleWorkflow(page, "lung-ct-densitometry", download);
}
