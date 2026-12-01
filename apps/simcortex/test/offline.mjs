import { loadCatalogueMRI, verifyReleasedReconstruction } from "./released-workflow.mjs";

export async function verifyOffline(page, { download }) {
  await loadCatalogueMRI(page);
  return verifyReleasedReconstruction(page, download);
}
