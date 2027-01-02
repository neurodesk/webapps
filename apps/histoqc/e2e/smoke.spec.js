// Browser smoke tests for HistoQC: verifies the built app boots with COOP/COEP
// isolation, shared app bar, theme toggle, info dialogs, and example failure/cancellation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots with shared imaging workspace and collapsed console", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator(".nd-console-container")).toHaveClass(/collapsed/);
});

test("shared app bar owns information actions and theme toggle", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("failed example download surfaces an error and allows retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[2]; // skin-he-png (582 KB, checksum-verified on retry)
  let attempts = 0;
  await page.route(example.files[0].url, (route) => {
    attempts++;
    return attempts === 1
      ? route.fulfill({ status: 503, body: "" })
      : route.continue();
  });

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  expect(attempts).toBe(2);
});

test("cancelling an in-flight example download leaves state clean and allows retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[2];
  let releaseFirst;
  let attempts = 0;

  await page.route(example.files[0].url, async (route) => {
    attempts++;
    if (attempts === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      await route.abort("aborted").catch(() => {});
      return;
    }
    await route.continue();
  });

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  releaseFirst?.();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();

  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  expect(attempts).toBe(2);
});
