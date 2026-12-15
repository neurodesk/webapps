import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exampleRetryTest } from "../../../test-utils/analysis-workflow.mjs";

const [example] = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("boots on workspace with collapsed log and disabled run button", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

exampleRetryTest(example);
