// Real browser smoke test for Lung CT Densitometry.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

function buildSyntheticCtNiftiGz(dims, values) {
  const nTotal = dims[0] * dims[1] * dims[2];
  const raw = new ArrayBuffer(352 + nTotal * 2);
  const dv = new DataView(raw);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(70, 4, true);
  dv.setInt16(72, 16, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, 2);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) dv.setUint8(344 + i, magic.charCodeAt(i));
  new Int16Array(raw, 352, nTotal).set(values);
  return gzipSync(Buffer.from(raw));
}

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

test("mouse M02 auto-segmentation example parity and preliminary dense-tissue warning", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });

  await expect(page.locator("#aerationPreset")).toHaveValue("preclinical_murine");
  await expect(page.locator("#advancedSettings")).toBeVisible();
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="aeration_map"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="air_fraction_map"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="lung_mask"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="histogram"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.diagnostics?.autoSegmented).toBe(true);
  expect(prov.diagnostics?.preliminaryThresholdMask).toBe(true);
  expect(prov.roiSummary[0].voxelCount).toBe(132544);
  expect(Math.abs(prov.roiSummary[0].meanHu - -384.7)).toBeLessThan(0.2);
  expect(Math.abs(prov.roiSummary[0].perc15Hu - -485.0)).toBeLessThan(0.5);
  expect(prov.warnings.some((w) => /Preliminary automatic HU-threshold mask/.test(w))).toBe(true);
});

test("Clear volume, primary slot drop, and page drop over example keep lung mask and Undo synchronized", async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto("./");

  const makeDrop = async (selector, name, bytes) => {
    const b64 = bytes.toString("base64");
    await page.evaluate(
      ({ sel, fileName, dataB64 }) => {
        const raw = Uint8Array.from(atob(dataB64), (c) => c.charCodeAt(0));
        const file = new File([raw], fileName, { type: "application/gzip" });
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = sel ? document.querySelector(sel) : window;
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      },
      { sel: selector, fileName: name, dataB64: b64 }
    );
  };

  const n = 8 * 8 * 8;
  const ctA = buildSyntheticCtNiftiGz([8, 8, 8], new Int16Array(n).fill(-700));
  const ctB = buildSyntheticCtNiftiGz([8, 8, 8], new Int16Array(n).fill(-800));
  const maskA = buildSyntheticCtNiftiGz([8, 8, 8], new Int16Array(n).fill(1));

  // 1. Custom preset shows custom HU cutoff controls; mask loaded hides auto-seg settings
  await page.locator("#aerationPreset").selectOption("custom");
  await expect(page.locator("#hyperHu")).toBeVisible();
  await page.locator("#imageInput").setInputFiles({ name: "ct_a.nii.gz", mimeType: "application/gzip", buffer: ctA });
  await page.locator("#maskInput").setInputFiles({ name: "mask_a.nii.gz", mimeType: "application/gzip", buffer: maskA });
  await expect(page.locator("#imageFiles")).toContainText("ct_a.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mask_a.nii.gz");
  await expect(page.locator("#advancedSettings")).toBeHidden();

  // 2. Dropping ct_b onto the primary slot clears mask_a and offers Undo restoring both
  await makeDrop("#imageSlot label.nd-file", "ct_b.nii.gz", ctB);
  await expect(page.locator("#imageFiles")).toContainText("ct_b.nii.gz");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator(".nd-status-undo")).toBeVisible();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("ct_a.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mask_a.nii.gz");

  // 3. Clicking Clear volume clears both CT volume and attached lung mask
  await page.locator("#imageClear").click();
  await expect(page.locator("#imageFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();

  // 4. Page-wide drop over loaded Example 1 offers Undo restoring both example files
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[0].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });
  await expect(page.locator("#imageFiles")).toContainText("mouse_thorax_m01_ct140.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mouse_thorax_m01_lung_mask.nii.gz");

  await makeDrop(null, "ct_b.nii.gz", ctB);
  await expect(page.locator("#imageFiles")).toContainText("ct_b.nii.gz");
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator(".nd-status-undo")).toBeVisible();

  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("mouse_thorax_m01_ct140.nii.gz");
  await expect(page.locator("#maskFiles")).toContainText("mouse_thorax_m01_lung_mask.nii.gz");
});
