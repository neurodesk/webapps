import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots and cross-origin isolation is active", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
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

analysisBrowserTests(test, automation.app, examples[0]);

test("runs both PROTEAS P17a and P08 examples, verifies downloads, and resets state on clear", async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  const state = page.locator("[data-neurodesk-examples]");

  // Example 1: PROTEAS P17a enlarging metastasis
  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60_000 });
  await expect(page.locator("#timepoints")).toHaveValue("0, 52, 140, 233, 322");
  await expect(page.locator("#targetLabels")).toHaveValue("2");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60_000 });
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report")).toContainText("18.140");
  await expect(page.locator("#report")).toContainText("PD");

  // Example 2: PROTEAS P08 multi-lesion regressing metastases
  await picker.selectOption(examples[1].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60_000 });
  await expect(page.locator("#timepoints")).toHaveValue("0, 48, 105, 193, 329");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60_000 });
  await expect(page.locator("#report")).toContainText("1.524");
  await expect(page.locator("#report")).toContainText("PR");

  // Verify artifact download works
  const dlPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toBe("tumor-kinetics_metrics.csv");

  // Clearing primary masks resets companion reference and study parameters cleanly
  await page.locator("#masksClear").click();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#timepoints")).toHaveValue("");
  await expect(page.locator("#targetLabels")).toHaveValue("all");
  await expect(page.locator("#referenceFiles")).toBeHidden();
  expect(pageErrors).toEqual([]);
});

test("replacing 4+ multi-3D masks offers Undo and Undo blocks same-task Run until files settle", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("./");

  // Build synthetic 3D NIfTI-1 mask files directly in browser context (4 frames + 1 replacement)
  const makeNiiBuffer = (val) => {
    const nx = 16;
    const ny = 16;
    const nz = 4;
    const n = nx * ny * nz;
    const buf = new ArrayBuffer(352 + n);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, nx, true);
    dv.setInt16(44, ny, true);
    dv.setInt16(46, nz, true);
    dv.setInt16(48, 1, true);
    dv.setInt16(70, 2, true);
    dv.setInt16(72, 8, true);
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, 1, true);
    dv.setFloat32(84, 1, true);
    dv.setFloat32(88, 1, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 1, true);
    dv.setUint8(123, 2);
    dv.setInt16(254, 1, true);
    dv.setFloat32(280, 1, true);
    dv.setFloat32(300, 1, true);
    dv.setFloat32(320, 1, true);
    dv.setUint8(344, 110);
    dv.setUint8(345, 43);
    dv.setUint8(346, 49);
    const body = new Uint8Array(buf, 352);
    for (let k = 1; k <= 2; k += 1) {
      for (let j = 2; j <= 13; j += 1) {
        for (let i = 2; i <= 13; i += 1) body[i + nx * j + nx * ny * k] = val;
      }
    }
    return Array.from(new Uint8Array(buf));
  };

  const b1 = makeNiiBuffer(2);
  const b2 = makeNiiBuffer(3);

  // Load 4 3D masks via picker + set custom study parameters
  await page.locator("#masksInput").setInputFiles([
    { name: "frame0.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b1) },
    { name: "frame1.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b1) },
    { name: "frame2.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b1) },
    { name: "frame3.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b1) },
  ]);
  await expect(page.locator("#masksFiles")).toBeVisible();
  await page.locator("#timepoints").fill("0, 10, 20, 30");
  await page.locator("#targetLabels").fill("2");

  // Replace with a different 2-file series -> Undo MUST be offered even though summary had 4 files!
  await page.locator("#masksInput").setInputFiles([
    { name: "other0.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b2) },
    { name: "other1.nii", mimeType: "application/octet-stream", buffer: Buffer.from(b2) },
  ]);
  await expect(page.locator("#timepoints")).toHaveValue("");
  const undoBtn = page.locator(".nd-status-undo");
  await expect(undoBtn).toBeVisible();

  // Click Undo and attempt to click Run in the SAME browser task -> must NOT start with replacement files
  const startedInSameTask = await page.evaluate(() => {
    const undo = document.querySelector(".nd-status-undo");
    const run = document.getElementById("runButton");
    undo.click();
    const disabledImmediately = run.disabled;
    run.click();
    return { disabledImmediately, statusText: document.getElementById("statusText").textContent };
  });
  expect(startedInSameTask.disabledImmediately).toBe(true);
  expect(startedInSameTask.statusText).not.toMatch(/Analysing/i);

  // After Undo settles, both the 4 original files AND restored parameters are back cleanly
  await expect(page.locator("#timepoints")).toHaveValue("0, 10, 20, 30");
  await expect(page.locator("#targetLabels")).toHaveValue("2");
  await expect(page.locator("#masksFiles")).toContainText("4 files");
  await expect(page.locator("#runButton")).toBeEnabled();
});
