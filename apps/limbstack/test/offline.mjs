import { expect } from "@playwright/test";
import { verifyThighReconstruction } from "../../../test-utils/public-limb.mjs";

export async function verifyOffline(page, { download }) {
  await page.locator("select[data-neurodesk-example]").selectOption("bolsterlee-calf-s04");
  await expect(page.locator("#fileInfo")).toContainText("FSE 2", { timeout: 60000 });
  return verifyThighReconstruction(page, download);
}
