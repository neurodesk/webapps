// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, and app boot. Runs against `vite preview`
// (see playwright.config.js) so it exercises the built, header-served output.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { dicomSeries } from "../../../test-utils/dicom-fixture.mjs";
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
  // Threaded ONNX Runtime needs this; asserts the shared isolation policy worked.
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

analysisBrowserTests(test, automation.app, examples[0]);

test("a new ASL acquisition restores personal timings and drops every example scan", async ({ page }) => {
  test.setTimeout(150000);
  await page.goto("./");
  const delay = page.locator("#delay");
  await delay.fill("2100");
  const [example] = examples;
  const control = example.files.find((file) => file.role === "control");
  const downloaded = page.waitForResponse((response) => {
    let request = response.request();
    while (request.redirectedFrom()) request = request.redirectedFrom();
    return response.ok() && request.url() === control.url;
  });
  await selectExample(page, example.id);
  const buffer = await (await downloaded).body();
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  await expect(delay).toHaveValue(String(example.automation.parameters.delay));
  await page.locator("#controlInput").setInputFiles({
    name: "uploaded-control.nii.gz",
    mimeType: "application/gzip",
    buffer,
  });
  await expect(page.locator("#controlFiles")).toHaveText("uploaded-control.nii.gz");
  await expect(delay).toHaveValue("2100");
  await expect(page.locator("#labelFiles")).toBeEmpty();
  await expect(page.locator("#m0Files")).toBeEmpty();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("one series per scan field, including extensionless DICOM slices", async ({ page }) => {
  test.setTimeout(180000);
  await page.goto("./");
  const first = dicomSeries({ series: 7, extension: "" });
  const second = dicomSeries({ series: 8 });
  const input = page.locator("#controlInput");
  await input.setInputFiles([...first, ...second]);
  await expect(page.locator("#statusText")).toContainText("one DICOM series", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await input.setInputFiles(first);
  await page.locator("#labelInput").setInputFiles(second);
  await page.locator("#m0Input").setInputFiles(dicomSeries({ series: 9 }));
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 30000 });
  // Each series contains the same pixel data. All four planes survive, and the difference is zero.
  const cells = page.locator("#report tbody tr td");
  await expect(cells.first()).toHaveText("1024");
  await expect(cells.nth(4)).toHaveText("0");
});
