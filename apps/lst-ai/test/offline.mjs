// Verify that the bundled pair populates both inputs and enables segmentation.
import { expect } from "@playwright/test";

export async function verifyOffline(page) {
  await expect(page.locator("#runButton")).toBeDisabled();
  const exampleSelect = page.locator("select[data-neurodesk-example]");
  await expect(exampleSelect).toBeVisible({ timeout: 30000 });
  await exampleSelect.selectOption("ms-t1-flair");
  await expect(page.locator("#fileInfo")).toContainText("MSLesSeg_P57_T1_FLAIR.nii.gz", { timeout: 60000 });
  await expect(page.locator("#t1Info")).toContainText("MSLesSeg_P57_T1_T1.nii.gz", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
}
