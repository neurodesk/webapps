// Verify that the bundled pair populates both inputs and enables segmentation.
import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";

export async function verifyOffline(page) {
  await expect(page.locator("#runButton")).toBeDisabled();
  await selectExample(page, "ms-t1-flair");
  await expect(page.locator("#fileInfo")).toContainText("MSLesSeg_P57_T1_FLAIR.nii.gz", { timeout: 60000 });
  await expect(page.locator("#t1Info")).toContainText("MSLesSeg_P57_T1_T1.nii.gz", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
}
