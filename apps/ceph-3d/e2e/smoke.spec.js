import { installTestExample } from "../../../test-utils/upload-only.mjs";
import { test, expect } from "@playwright/test";
import { checkReportViews } from "../../../test-utils/dental-file-drop.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { syntheticCeph3dFile, uploadFixture } from "../test/offline.mjs";

const examples = JSON.parse(readFileSync(new URL("../../../test/example-fixtures/ceph-3d.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("boots cleanly, runs pinned synthetic 3D CBCT cephalometry, and renders 3 artifacts", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();

  await uploadFixture(page);
  await expect(page.locator("#cbctFileInfo")).toContainText("synthetic-ceph3d-cbct.nii.gz", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Ceph 3D ready");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  await checkReportViews(page);
  await expect(page.locator("#report")).toContainText("SNA / SNB / ANB");
  await expect(page.locator("#report")).toContainText("Ramal height");
});

test("example retry, cancellation, and neurodeskAutomation download checksum verification", async ({ page }) => {
  const example = examples[0];
  const cbct = await syntheticCeph3dFile();
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      contentType: "application/gzip",
      headers: { "access-control-allow-origin": "*" },
      body: cbct.buffer,
    });
  });

  await page.goto("./");
  await installTestExample(page, example);
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");

  await page.locator("#neurodesk-input-transfer").setInputFiles(cbct);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "cbct" });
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

test("example loading can be cancelled cleanly from footer cancel control", async ({ page }) => {
  const example = examples[0];
  let releaseFetch;
  const blocked = new Promise((r) => { releaseFetch = r; });
  await page.context().route(example.files[0].url, async (route) => {
    await blocked;
    await route.abort();
  });
  await page.goto("./");
  await installTestExample(page, example);
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  releaseFetch();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#cancelButton")).toBeHidden();
});
