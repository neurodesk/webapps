// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, and app boot. Runs against `vite preview`
// (see playwright.config.js) so it exercises the built, header-served output.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { downloadedBytes, exampleFailureAndCancelTests, selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("the automation operation downloads exactly its declared input copy", async ({ page }) => {
  const bytes = Buffer.from("template pass-through example");
  await page.goto("/");
  await page.locator("#neurodesk-input-transfer").setInputFiles({ name: "input.nii", mimeType: "application/octet-stream", buffer: bytes });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {});
  });
  await expect.poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state)).toBe("succeeded");
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(report.provenance.scientificProcessing).toBe(false);
  expect(report.artifacts.output.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  const download = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "output" }));
  expect(readFileSync(await (await download).path())).toEqual(bytes);
});

test("app boots", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  // Threaded ONNX Runtime needs this; asserts the shared isolation policy worked.
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

for (const example of examples) {
  test(`example ${example.id} runs the demonstration and downloads its unchanged image`, async ({ page }) => {
    test.setTimeout(120000);
    await page.goto("/");
    const downloaded = downloadedBytes(page, example.files[0].url);
    await selectExample(page, example.id);
    await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120000 });
    await expect(page.locator("#runButton")).toBeEnabled();
    const inputBytes = await downloaded;
    expect(inputBytes.length).toBeGreaterThan(0);
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Input copy ready · no scientific processing applied");
    const downloadPromise = page.waitForEvent("download");
    await page.locator("#resultList").getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(example.files[0].name);
    expect(readFileSync(await download.path())).toEqual(inputBytes);
  });
}

exampleFailureAndCancelTests(examples[0], { retryBody: "sample image bytes", checkEnabledAfterCancel: false });
