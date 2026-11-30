import { loadCatalogueMRI, verifyReleasedReconstruction } from "./released-workflow.mjs";

export async function verifyOffline(page, { download }) {
  await loadCatalogueMRI(page);
  if (process.env.SIMCORTEX_RELEASED_ASSETS !== "1") {
    return { acquisition: "Verified offline catalogue MRI", reconstruction: "Owner validation pending" };
  }
  return verifyReleasedReconstruction(page, download);
}
