import { installTestExample } from "../../../test-utils/upload-only.mjs";
import { test, expect } from "@playwright/test";
import { checkReportViews } from "../../../test-utils/dental-file-drop.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { syntheticPrepFiles, uploadFixture } from "../test/offline.mjs";

const examples = JSON.parse(readFileSync(new URL("../../../test/example-fixtures/prep-checker.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("boots cleanly, analyzes pinned synthetic crown prep + opposing arch, and exports 4 artifacts", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();

  await uploadFixture(page);
  await expect(page.locator("#prepFileInfo")).toContainText("synthetic-crown-prep.stl", { timeout: 60000 });
  await expect(page.locator("#oppFileInfo")).toContainText("synthetic-opposing-tooth.stl", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Prep check ready");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  await checkReportViews(page);
  await expect(page.locator("#report")).toContainText("Mean opposing-wall TOC estimate");
  await expect(page.locator("#report")).toContainText("Buccolingual opposing-wall TOC");
  await expect(page.locator("#report")).toContainText("Undercut surface area");
  await expect(page.locator("#report")).toContainText("Occlusal clearance");
});

test("example failure retries cleanly and neurodeskAutomation exports verified PLY", async ({ page }) => {
  const example = examples[0];
  const files = syntheticPrepFiles();
  let attempts = 0;
  await page.context().route(example.files[0].url, (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      contentType: "model/stl",
      headers: { "access-control-allow-origin": "*" },
      body: files.prep.buffer,
    });
  });
  await page.context().route(example.files[1].url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "model/stl",
      headers: { "access-control-allow-origin": "*" },
      body: files.opposing.buffer,
    }),
  );

  await page.goto("./");
  await installTestExample(page, example);
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");

  await page.locator("#neurodesk-input-transfer").setInputFiles(files.prep);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("adopt", { role: "preparation" }));
  await page.locator("#neurodesk-input-transfer").setInputFiles(files.opposing);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "opposing" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: { minClearanceMm: 1.5 } });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state))
    .toBe("succeeded");
  const snap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "mesh" }));
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(snap.report.artifacts.mesh.sha256);

  // Second automation run without opposing input must clear stale antagonist state
  await page.locator("#neurodesk-input-transfer").setInputFiles(files.prep);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "preparation" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: { minClearanceMm: 1.5 } });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state))
    .toBe("succeeded");
  const snapNoOpp = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snapNoOpp.report.provenance.results.clearance.evaluated).toBe(false);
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
  await installTestExample(page, example);
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  releaseFetch();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#cancelButton")).toBeHidden();
});
