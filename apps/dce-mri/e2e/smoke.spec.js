// Real browser smoke test for DCE-MRI.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { nii } from "../../../test-utils/analysis-volume.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

analysisBrowserTests(test, automation.app, examples[0]);

test("switches models, hides irrelevant settings, and runs with optional mask cleared", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("./");
  await selectExample(page, examples[0].id);

  // Relative mode rejects compartmental models cleanly (prevents mislabelled uncalibrated Ktrans/vp)
  await page.locator("#model").selectOption("Patlak");
  await page.locator("#advancedSettings summary").click();
  await expect(page.locator("#iaucWindowS")).toBeHidden();
  await expect(page.locator("#patlakStartS")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("valid only for model-free iAUC", { timeout: 30000 });
  await expect(page.locator('#resultList [data-stage="ktrans"]')).toHaveCount(0);

  // Switch to SPGR with illustrative 3 ms RF spacing and verify Patlak & ExtendedTofts produce calibrated maps
  await page.locator("#signalMode").selectOption("spgr");
  await expect(page.locator("#trMs")).toHaveValue("");
  await expect(page.locator("#flipAngleDeg")).toHaveValue("");
  await page.locator("#trMs").fill("3");
  await page.locator("#flipAngleDeg").fill("14");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="ktrans"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="vp"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="iauc"]')).toHaveCount(0);

  // Switch to ExtendedTofts: produces ktrans, ve, vp, kep
  await page.locator("#model").selectOption("ExtendedTofts");
  await expect(page.locator("#report")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });
  await expect(page.locator('#resultList [data-stage="ktrans"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ve"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="vp"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="kep"]')).toHaveCount(1);

  // Clear optional mask removes only the mask while keeping primary DCE-MRI scan and timing intact
  await page.locator("#maskClear").click();
  await expect(page.locator("#maskClear")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#dceFiles")).toBeVisible();
  await expect(page.locator("#timingFiles")).toBeVisible();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("SPGR accepts excitation spacing but never substitutes the partition period", async ({ page }) => {
  await page.goto("./");
  const [scan] = nii([120, 150]);
  const buffer = Buffer.from(await scan.arrayBuffer());
  const upload = (name, metadata) => page.locator("#dceInput").setInputFiles([
    { name: name + ".nii", mimeType: "application/octet-stream", buffer },
    { name: name + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(metadata)) },
  ]);
  await upload("series", { RepetitionTimeExcitation: 0.005, RepetitionTime: 0.15, FlipAngle: 12 });
  await expect(page.locator("#trMs")).toHaveValue("5");
  await expect(page.locator("#flipAngleDeg")).toHaveValue("12");
  await upload("replacement", { RepetitionTime: 0.15 });
  await expect(page.locator("#trMs")).toHaveValue("");
  await expect(page.locator("#flipAngleDeg")).toHaveValue("");
  await page.locator("#timingInput").setInputFiles({
    name: "timing.csv", mimeType: "text/csv", buffer: Buffer.from("time_s\n0\n5\n"),
  });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("RF excitation spacing");
  await page.locator("#trMs").fill("5");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Flip angle");
});
