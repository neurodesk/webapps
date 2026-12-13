// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, and app boot. Runs against `vite preview`
// (see playwright.config.js) so it exercises the built, header-served output.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { nii } from "../../../test-utils/analysis-volume.mjs";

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

test("automation uses the supplied roles and reports the downloaded measurements", async ({ page }) => {
  await page.goto("./");
  for (const [role, voxels] of Object.entries({ reference: [1, 1, 0], candidate: [0, 1, 1] })) {
    const [file] = nii(voxels);
    await page.locator("#neurodesk-input-transfer").setInputFiles({
      name: role + ".nii",
      mimeType: "application/x-nifti",
      buffer: Buffer.from(await file.arrayBuffer()),
    });
    await page.evaluate((role) => globalThis.neurodeskAutomation.dispatch("adopt", { role }), role);
  }
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("start", { operation: "analyze" }));
  const snapshot = () => page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  await expect.poll(async () => (await snapshot()).state, { timeout: 30000 }).toBe("succeeded");
  const { report } = await snapshot();
  const [artifactId, artifact] = Object.entries(report.artifacts).find(([, item]) => item.role === "metrics");
  const pending = page.waitForEvent("download");
  await page.evaluate(
    (artifactId) => globalThis.neurodeskAutomation.dispatch("download", { artifactId }),
    artifactId
  );
  const bytes = readFileSync(await (await pending).path());
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.sha256);
  expect(bytes.toString("utf8").split("\n")[1].split(",")[1]).toBe("0.5");
});
