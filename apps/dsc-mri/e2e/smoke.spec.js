// Real browser smoke test for DSC-MRI Brain Perfusion.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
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
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true }),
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

test("preload example parity, BSW/method switching, and field-drop Undo companion restoration", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  // Only imageInput is kind="image"; maskInput and aifMaskInput are kind="mask"
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#aifMaskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Load Example 2: UPENN-GBM-00007 (3 cc preload)
  const picker = page.locator("select[data-neurodesk-example]");
  await selectExample(page, examples[1].id);

  await expect(page.locator("#teMs")).toHaveValue("45");
  await expect(page.locator("#trSec")).toHaveValue("2");
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });
  await expect(page.locator("#gl1")).toBeVisible();

  // Run default oSVD + BSW and verify provenance matches dual-container oracle
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="rcbv"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="rcbv_norm"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="rcbf"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mtt"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="k2"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="curves"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="aif_mask"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.summary?.validVoxelCount).toBe(15572);
  expect(Math.abs(prov.summary?.rcbv?.median - 40.55)).toBeLessThan(0.15);
  expect(Math.abs(prov.summary?.mtt?.median - 9.12)).toBeLessThan(0.1);
  expect(Math.abs(prov.summary?.aifPeak - 27.11)).toBeLessThan(0.1);

  // Switch to sSVD (verifies auto-default 0.20) then cSVD (0.15) + no leakage correction: K2 artifact omitted
  await page.locator("#advancedSettings summary").click();
  await page.locator("#deconvolutionMethod").selectOption("sSVD");
  await expect(page.locator("#svdThreshold")).toBeVisible();
  await expect(page.locator("#svdThreshold")).toHaveValue("0.2");
  await page.locator("#deconvolutionMethod").selectOption("cSVD");
  await expect(page.locator("#svdThreshold")).toHaveValue("0.15");
  await page.locator("#leakageCorrection").selectOption("none");
  await expect(page.locator("#oiThreshold")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="rcbv"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="k2"]')).toHaveCount(0);

  // Page-drop another primary scan over the loaded example -> blanks stale timings;
  // Undo restores the example scan AND example acquisition timings (TE=45 ms, TR=2 s).
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_ex_replace_dsc.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_ex_replace_dsc.nii");
  await expect(page.locator("#trSec")).toHaveValue("");
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("upenn_gbm_00007_dsc_3t_preload.nii.gz");
  await expect(page.locator("#teMs")).toHaveValue("45");
  await expect(page.locator("#trSec")).toHaveValue("2");

  // Load Subject A via picker, add ROI mask & AIF mask, then page-drop Subject B ->
  // stale masks clear -> Undo restores Subject A + ROI mask + AIF mask!
  await page.locator("#imageInput").setInputFiles({
    name: "subj_a_dsc.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_a_dsc.nii");
  for (const [sel, name] of [
    ["#maskInput", "subj_a_mask.nii"],
    ["#aifMaskInput", "subj_a_aif.nii"],
  ]) {
    await page.locator(sel).setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
  }
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#aifMaskFiles")).toContainText("subj_a_aif.nii");

  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_b_dsc.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_b_dsc.nii");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#aifMaskFiles")).toBeHidden();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("subj_a_dsc.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#aifMaskFiles")).toContainText("subj_a_aif.nii");

  // Clear scan only (keeping both masks loaded!), then page-drop scan -> Undo restores EMPTY scan slot + both masks!
  await page.locator("#imageClear").click();
  await expect(page.locator("#imageFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#aifMaskFiles")).toContainText("subj_a_aif.nii");

  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_d_dsc.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_d_dsc.nii");
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");
  await expect(page.locator("#aifMaskFiles")).toContainText("subj_a_aif.nii");

  // Explicit Clear cancels any pending Undo banner
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_c_dsc.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator(".nd-status-undo")).toBeVisible();
  await page.locator("#imageClear").click();
  await expect(page.locator(".nd-status-undo")).toBeHidden();
});
