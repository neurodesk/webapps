import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
import { test, expect } from "@playwright/test";
import { checkReportViews } from "../../../test-utils/dental-file-drop.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { syntheticArchPairFiles } from "../test/offline.mjs";

const examples = regressionFixtures('arch-analysis');
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadRow(page, label) {
  const pending = page.waitForEvent("download");
  await page
    .locator("#resultList .nd-volume-toggle")
    .filter({ hasText: label })
    .getByRole("button", { name: "Download", exact: true })
    .click();
  const dl = await pending;
  const path = await dl.path();
  return { name: dl.suggestedFilename(), bytes: readFileSync(path), text: readFileSync(path, "utf8") };
}

test("boots cleanly with shared app bar, COOP/COEP, collapsed log, and disabled run", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);

  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("Bolton");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
});

test("pinned synthetic example runs Bolton, Little, and Spee analysis and downloads verified artifacts", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#upperFileInfo")).toContainText("synthetic-upper-arch.stl", { timeout: 60000 });
  await expect(page.locator("#lowerFileInfo")).toContainText("synthetic-lower-arch.stl", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Bolton Ant 77.2%");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  await checkReportViews(page);
  await expect(page.locator("#report")).toContainText("Bolton Anterior Ratio");
  await expect(page.locator("#report")).toContainText("Little's Irregularity Index");

  const csv = await downloadRow(page, "Orthodontic arch metrics");
  expect(csv.name).toBe("arch-analysis-metrics.csv");
  expect(csv.text).toContain("bolton_anterior_ratio");
  expect(csv.text).toContain("curve_of_spee_mean");
});

test("example download failure can retry cleanly and neurodeskAutomation succeeds", async ({ page }) => {
  const example = examples[0];
  const pair = syntheticArchPairFiles();
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      contentType: "model/stl",
      headers: { "access-control-allow-origin": "*" },
      body: pair.upper.buffer,
    });
  });
  await page.context().route(example.files[1].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "model/stl",
      headers: { "access-control-allow-origin": "*" },
      body: pair.lower.buffer,
    }),
  );

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
  expect(attempts).toBe(2);

  await page.locator("#neurodesk-input-transfer").setInputFiles(pair.upper);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("adopt", { role: "upper" }));
  await page.locator("#neurodesk-input-transfer").setInputFiles(pair.lower);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "lower" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: {} });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state))
    .toBe("succeeded");
  const snap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }));
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(snap.report.artifacts.metrics.sha256);
});

test("example loading can be cancelled cleanly from the footer cancel control", async ({ page }) => {
  const example = examples[0];
  let releaseFetch;
  const blocked = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  await page.context().route(example.files[0].url, async (route) => {
    await blocked;
    await route.abort();
  });

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await addRegressionFixture(page, example);
  await picker.selectOption(example.id);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  releaseFetch();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#cancelButton")).toBeHidden();
});
