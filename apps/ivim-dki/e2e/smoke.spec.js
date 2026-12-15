// Real browser smoke test for IVIM & DKI.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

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

test("IVIM abdomen example, mode-specific controls, provenance hygiene, and page-drop routing", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  // Verify initial DKI control visibility and file-input page-drop routing attributes
  await expect(page.locator("#imageInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#bvalInput")).toHaveAttribute("data-neurodesk-input", "gradients");
  await expect(page.locator("#bvecInput")).toHaveAttribute("data-neurodesk-input", "gradients");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#bvecSlot")).toBeVisible();

  // Select the second example: OSIPI TF2.4 3T human abdomen IVIM (no .bvec)
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });

  // Mode switched to IVIM: bvec slot hidden/inert, IVIM controls shown
  await expect(page.locator("#mode")).toHaveValue("ivim");
  await expect(page.locator("#bvecSlot")).toBeHidden();
  await expect(page.locator("#ivimEstimator")).toBeVisible();
  await expect(page.locator("#dkiEstimator")).toBeHidden();

  // Run IVIM analysis and verify all IVIM output artifacts
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="metrics"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="curves"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ivim_f"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ivim_d"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ivim_dstar"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="ivim_fdstar"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="valid_mask"]')).toHaveCount(1);

  // Download provenance and verify inactive bvec input and dkiEstimator did not leak into provenance
  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const provText = await readFile(await provDownload.path(), "utf8");
  const prov = JSON.parse(provText);
  expect(prov.parameters?.mode).toBe("ivim");
  expect("bvec" in (prov.sources ?? {})).toBe(false);
  expect("dkiEstimator" in (prov.parameters ?? {})).toBe(false);
  expect("maskThresholdPct" in (prov.parameters ?? {})).toBe(false);

  // Switch back to DKI with the IVIM dataset (which lacks .bvec) -> actionable error
  await page.locator("#mode").selectOption("dki");
  await expect(page.locator("#bvecSlot")).toBeVisible();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/\.bvec/i, { timeout: 15000 });

  // Verify nd-file-field host attributes survived run lifecycle
  await expect(page.locator("#bvalInput")).toHaveAttribute("data-neurodesk-input", "gradients");
  await expect(page.locator("#bvecInput")).toHaveAttribute("data-neurodesk-input", "gradients");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Regression I6 (case 1): dropping DWI + bval + bvec in IVIM mode preserves .bvec for switching to DKI
  await page.locator("#mode").selectOption("ivim");
  await expect(page.locator("#bvecSlot")).toBeHidden();
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "drop_dwi.nii", { type: "application/octet-stream" }));
    dt.items.add(new File(["0 1000\n"], "drop_dwi.bval", { type: "text/plain" }));
    dt.items.add(new File(["0 1\n0 0\n0 0\n"], "drop_dwi.bvec", { type: "text/plain" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("drop_dwi.nii");
  await expect(page.locator("#bvalFiles")).toContainText("drop_dwi.bval");
  await expect(page.locator("#maskFiles")).toBeHidden();

  // Regression I6 (case 2): dropping a lone .bvec in IVIM mode routes to #bvecInput and keeps loaded personal DWI
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["0 1\n0 0\n0 0\n"], "updated.bvec", { type: "text/plain" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#imageFiles")).toContainText("drop_dwi.nii");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#mode").selectOption("dki");
  await expect(page.locator("#bvecFiles")).toContainText("updated.bvec");

  // Regression Sol B3: manually replacing a personal DWI clears stale .bval, .bvec, and mask and disables Run
  await page.locator("#maskInput").setInputFiles({
    name: "subject_a_mask.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await expect(page.locator("#maskFiles")).toContainText("subject_a_mask.nii");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#imageInput").setInputFiles({
    name: "subject_b_dwi.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await expect(page.locator("#imageFiles")).toContainText("subject_b_dwi.nii");
  await expect(page.locator("#bvalFiles")).toBeHidden();
  await expect(page.locator("#bvecFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  // On a fresh page with an empty mask slot, dropping two NIfTI files + bval + bvec never fills maskInput
  await page.reload();
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "scan_a.nii", { type: "application/octet-stream" }));
    dt.items.add(new File([new Uint8Array(352)], "scan_b.nii", { type: "application/octet-stream" }));
    dt.items.add(new File(["0 1000\n"], "scan_a.bval", { type: "text/plain" }));
    dt.items.add(new File(["0 1\n0 0\n0 0\n"], "scan_a.bvec", { type: "text/plain" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#bvalFiles")).toContainText("scan_a.bval");
  await expect(page.locator("#bvecFiles")).toContainText("scan_a.bvec");
  await expect(page.locator("#maskFiles")).toBeHidden();
});
