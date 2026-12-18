// Real browser smoke test for Magnetization Transfer MRI.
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

test("B1+-corrected MPM example, MTR mode switch, input role isolation, and Undo companion restoration", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("./");

  // Only MTw is primary kind="image"; PDw, T1w, B1+, and ROI mask are kind="mask" so whole-page drops never mis-route contrasts.
  await expect(page.locator("#mtwInput")).toHaveAttribute("data-neurodesk-input", "image");
  await expect(page.locator("#pdwInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#t1wInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#b1mapInput")).toHaveAttribute("data-neurodesk-input", "mask");
  await expect(page.locator("#maskInput")).toHaveAttribute("data-neurodesk-input", "mask");

  // Load Example 2: 3T human brain MPM + B1+ (qMRI-BIDS ds-mpm)
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption(examples[1].id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 60000,
  });

  await expect(page.locator("#mode")).toHaveValue("mtsat");
  await expect(page.locator("#b1mapFiles")).toContainText("mpm_b1_map_pct.nii.gz");
  // Immediate input slice preview appears before clicking Compute MT maps
  await expect(page.locator("#emptyState")).toBeHidden({ timeout: 15000 });
  await expect(page.locator("#gl1")).toBeVisible();
  await expect(page.locator("#location")).toContainText("Input: mpm_b1_mtw.nii.gz");

  // Run B1+-corrected MTsat analysis and verify artifacts + provenance values
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="mtsat"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="t1_s"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="r1_s1"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mtr"]')).toHaveCount(1);

  const [provDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="provenance"] button:has-text("Download")').click(),
  ]);
  const prov = JSON.parse(await readFile(await provDownload.path(), "utf8"));
  expect(prov.mode).toBe("mtsat");
  expect(prov.b1Corrected).toBe(true);
  expect(prov.parameters?.b1Units).toBe("percent");
  expect(prov.overall?.mtsat?.count).toBe(327436);
  expect(Math.abs(prov.overall?.mtsat?.median - 0.668)).toBeLessThan(0.02);
  expect(Math.abs(prov.overall?.t1?.median - 1.386)).toBeLessThan(0.02);

  // Switch to 2-volume MTR mode: T1w & B1+ slots hidden + inert, protocol fields hidden, run succeeds without MTsat/T1
  await page.locator("#mode").selectOption("mtr");
  await expect(page.locator("#t1wSlot")).toBeHidden();
  await expect(page.locator("#b1mapSlot")).toBeHidden();
  await expect(page.locator("#mtFlipDeg")).toBeHidden();
  await expect(page.locator("#fileInfo")).toHaveText("2 files selected");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });
  await expect(page.locator('#resultList [data-stage="mtr"]')).toHaveCount(1);
  await expect(page.locator('#resultList [data-stage="mtsat"]')).toHaveCount(0);
  await expect(page.locator('#resultList [data-stage="t1_s"]')).toHaveCount(0);

  // Load all 5 roles for subject A -> switch to MTR -> drop subject B MTw -> Undo -> switch back to MTsat -> ALL 5 roles return!
  await page.locator("#mode").selectOption("mtsat");
  for (const [sel, name] of [
    ["#mtwInput", "subj_a_mtw.nii"],
    ["#pdwInput", "subj_a_pdw.nii"],
    ["#t1wInput", "subj_a_t1w.nii"],
    ["#b1mapInput", "subj_a_b1.nii"],
    ["#maskInput", "subj_a_mask.nii"],
  ]) {
    await page.locator(sel).setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
  }
  await expect(page.locator("#mtwFiles")).toContainText("subj_a_mtw.nii");
  await expect(page.locator("#pdwFiles")).toContainText("subj_a_pdw.nii");
  await expect(page.locator("#t1wFiles")).toContainText("subj_a_t1w.nii");
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");

  await page.locator("#mode").selectOption("mtr");
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "subj_b_mtw.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#mtwFiles")).toContainText("subj_b_mtw.nii");
  await expect(page.locator("#pdwFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();

  await page.locator(".nd-status-undo").click();
  await page.locator("#mode").selectOption("mtsat");
  await expect(page.locator("#mtwFiles")).toContainText("subj_a_mtw.nii");
  await expect(page.locator("#pdwFiles")).toContainText("subj_a_pdw.nii");
  await expect(page.locator("#t1wFiles")).toContainText("subj_a_t1w.nii");
  await expect(page.locator("#b1mapFiles")).toContainText("subj_a_b1.nii");
  await expect(page.locator("#maskFiles")).toContainText("subj_a_mask.nii");

  // Replacing PDw manually must also clear stale MTw/T1w/B1+/mask and disable Run so subjects cannot mix!
  await page.locator("#pdwInput").setInputFiles({
    name: "subj_b_pdw.nii",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(352),
  });
  await expect(page.locator("#pdwFiles")).toContainText("subj_b_pdw.nii");
  await expect(page.locator("#mtwFiles")).toBeHidden();
  await expect(page.locator("#t1wFiles")).toBeHidden();
  await expect(page.locator("#b1mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  // Multi-file page drop never mis-routes into pdwInput, t1wInput, b1mapInput, or maskInput
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(352)], "drop_1.nii", { type: "application/octet-stream" }));
    dt.items.add(new File([new Uint8Array(352)], "drop_2.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.locator("#pdwFiles")).toHaveText("subj_b_pdw.nii");
  await expect(page.locator("#t1wFiles")).toBeHidden();
  await expect(page.locator("#b1mapFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
});
