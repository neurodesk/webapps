import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));

test("pinned synthetic DE table plots Volcano and MA, shows FKBP5, and downloads CSV", async ({ page }) => {
  const example = examples[0];
  await page.goto("./");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Plot ready · 5 up · 4 down", { timeout: 60000 });

  await expect(page.locator("#canvas")).toHaveAttribute("data-plot-mode", "volcano");
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "MA", exact: true }).click();
  await expect(page.locator("#canvas")).toHaveAttribute("data-plot-mode", "ma");
  await expect(page.locator("#viewerPrimary")).toContainText("MA ·");
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Hits Table", exact: true }).click();
  await expect(page.locator("#report")).toContainText("FKBP5");

  const pending = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: "Significant hits (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const dl = await pending;
  const csv = readFileSync(await dl.path(), "utf8");
  expect(csv).toContain("FKBP5,up,");
});
