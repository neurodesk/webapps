import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";
import { verifyThighReconstruction } from "../../../test-utils/public-limb.mjs";

export async function verifyOffline(page, { download }) {
  await selectExample(page, "bolsterlee-calf-s04");
  await expect(page.locator("#fileInfo")).toContainText("FSE 2");
  return verifyThighReconstruction(page, download);
}
