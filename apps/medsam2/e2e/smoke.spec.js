// Real browser smoke tests for MedSAM2: boot, COOP/COEP isolation, shared app bar & theme.
import { test, expect } from "@playwright/test";

test("app boots cleanly with prompt workspace and collapsed log", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#emptyState")).toBeVisible();
  await expect(page.locator("#propagateButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});
