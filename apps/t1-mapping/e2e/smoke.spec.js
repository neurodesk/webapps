// Real browser smoke test for T1 Mapping.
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

test("VFA + B1+ 3D brain example, hidden-mode parameter isolation, IR switch, page-drop protection, and Undo companion restoration", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  // Verify mask classification on B1+ and ROI mask inputs (excluded from whole-page drop routing)
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#b1mapInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Select Example 1: 3T human brain VFA SPGR + B1+ (ds-mpm)
  await selectExample(page, "qmri-bids-vfa-brain");

  // Mode switched to VFA: B1+ map loaded & VFA controls visible, IR/MOLLI controls hidden
  await expect(page.locator("#mode")).toHaveValue("vfa");
  await expect(page.locator("#b1mapSlot")).toBeVisible();
  await expect(page.locator("#b1mapFiles")).toContainText("brain_vfa_b1_pct.nii.gz");
  await expect(page.locator("#flipAnglesDeg")).toBeVisible();
  await expect(page.locator("#inversionTimesMs")).toBeHidden();
  // Input volume slice preview must appear immediately on example load before clicking Fit T1 map
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });
  await expect(page.locator("#gl1")).toBeVisible();
  await expect(page.locator("#location")).toContainText("Input: brain_vfa_spgr.nii.gz");

  // Clear hidden MOLLI apparent T1* bound before running VFA -> must NOT block VFA run
  await page.locator("#mode").selectOption("molli");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#t1StarMinMs").fill("");
  await page.locator("#mode").selectOption("vfa");
  await expect(page.locator("#t1StarMinMs")).toBeHidden();

  // Run B1+-corrected VFA analysis and verify VFA artifacts + provenance hygiene
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="t1_ms"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="r1_s1"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="m0"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="fit_r2"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="t1star_ms"]')).toHaveCount(0);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.parameters?.mode).toBe("vfa");
  expect(prov.parameters?.b1Units).toBe("percent");
  expect(prov.acquisition?.b1Corrected).toBe(true);
  expect(prov.wholeSummary?.validVoxels).toBe(93690);
  expect(Math.abs(prov.wholeSummary?.t1Ms?.median - 1213.52)).toBeLessThan(0.5);
  expect("inversionTimesMs" in (prov.parameters ?? {})).toBe(false);
  expect("t1StarMinMs" in (prov.parameters ?? {})).toBe(false);

  // Switch to MOLLI example, clear hidden VFA TR + MOLLI T1* min, switch to IR -> must succeed!
  await selectExample(page, "ukrin-renal-molli");
  await page.locator("#mode").selectOption("vfa");
  await page.locator("#trMs").fill("");
  await page.locator("#mode").selectOption("molli");
  await page.locator("#t1StarMinMs").fill("");
  await page.locator("#mode").selectOption("ir");
  await expect(page.locator("#b1mapSlot")).toBeHidden();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="amplitude"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="inv_ratio"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="t1star_ms"]')).toHaveCount(0);

  // Verify mask attributes survived completed runs
  await expect(page.locator("#b1mapInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Manual personal scan A + B1+ + ROI mask -> page-drop scan B clears stale companions -> Undo restores ALL THREE!
  await page.locator("#mode").selectOption("vfa");
  await page.locator("#imageInput").setInputFiles({
    name: "subj_a_vfa.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await page.locator("#b1mapInput").setInputFiles({
    name: "subj_a_b1.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await page.locator("#maskInput").setInputFiles({
    name: "subj_a_mask.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_a_vfa.nii");
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");

  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_b_vfa.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("subj_b_vfa.nii");
  await expect(page.locator("#b1mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();

  // Click Undo in status bar -> scan A, B1+ A, and mask A ALL return!
  await page.locator(".nd-status-undo").click();
  await expect(page.locator("#imageFiles")).toContainText("subj_a_vfa.nii");
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");

  // Page-wide drop of two NIfTI files never populates b1mapInput or maskInput
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "drop_a.nii", { type: "application/octet-stream" }));
    dt.items.add(new File([new Uint8Array(352)], "drop_b.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#b1mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
});

test("replacing a companion keeps the primary and uses only the new file and units", async ({ page }) => {
  await page.goto("./");
  const upload = (role, name) => page.locator("#" + role + "Input").setInputFiles({
    name,
    mimeType: "application/octet-stream",
    buffer: Buffer.from([1, 2, 3]),
  });
  await upload("image", "scan.nii");
  await upload("b1map", "percent.nii");
  await page.locator("#b1Units").selectOption("percent", { force: true });
  await upload("b1map", "relative.nii");
  await expect(page.locator("#b1mapFiles")).toHaveText("relative.nii");
  await expect(page.locator("#b1Units")).toHaveValue("relative");
  await upload("mask", "old.nii");
  await upload("mask", "new.nii");
  await expect(page.locator("#maskFiles")).toHaveText("new.nii");
  await expect(page.locator("#imageFiles")).toHaveText("scan.nii");
  await expect(page.locator("#b1mapFiles")).toHaveText("relative.nii");
});
